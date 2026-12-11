import type { VercelRequest, VercelResponse } from '@vercel/node';

const GITHUB_OWNER = 'chukwujekwuabrahamthebest247-hash';
const GITHUB_REPO = 'omniagent-app';
const GITHUB_BRANCH = 'main';

const OPENAI_BASE_URL = (process.env.OPENAI_BASE_URL || '').replace(/\/+$/, '');
const OPENAI_API_KEY = process.env.OPENAI_API_KEY || 'studiox-local';
const DEFAULT_MODEL = process.env.STUDIOX_MODEL || 'qwen3-vl-4b';

function extractText(content: any): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((part: any) => part?.text || '').join('\n');
  }
  return JSON.stringify(content || '');
}

async function callStudioXModel(
  messages: Array<{ role: string; content: string }>,
  temperature = 0.2,
  maxTokens = 2048
): Promise<string> {
  if (!OPENAI_BASE_URL) throw new Error('OPENAI_BASE_URL is missing in Vercel.');

  const endpoint = OPENAI_BASE_URL.endsWith('/v1')
    ? `${OPENAI_BASE_URL}/chat/completions`
    : `${OPENAI_BASE_URL}/v1/chat/completions`;

  const response = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${OPENAI_API_KEY}`,
    },
    body: JSON.stringify({
      model: DEFAULT_MODEL,
      messages,
      temperature,
      max_tokens: maxTokens,
    }),
  });

  if (!response.ok) {
    throw new Error(`Studio X AI server error (${response.status}): ${await response.text()}`);
  }

  const data = await response.json();
  return data.choices?.[0]?.message?.content || '';
}

async function locateRelevantWindows(fullCode: string, instructions: string): Promise<string> {
  const lines = fullCode.split('\n');
  if (lines.length <= 160 && fullCode.length <= 8000) {
    return fullCode;
  }

  const rangeMatch = instructions.match(/lines?\s*(\d+)(?:\s*[-–to]+\s*(\d+))?/i);
  if (rangeMatch) {
    const startNum = parseInt(rangeMatch[1], 10);
    const endNum = rangeMatch[2] ? parseInt(rangeMatch[2], 10) : startNum + 60;
    const startIdx = Math.max(0, startNum - 20);
    const endIdx = Math.min(lines.length, endNum + 20);
    return lines.slice(startIdx, endIdx).join('\n');
  }

  let searchTerms: string[] = [];
  try {
    const rawTerms = await callStudioXModel(
      [
        {
          role: 'system',
          content:
            'Extract 1 to 3 short, exact code search keywords or strings likely to appear in the target code for the user request. Output ONLY a JSON array of strings, e.g. ["facebook", "handleOAuth"].',
        },
        { role: 'user', content: instructions },
      ],
      0.0,
      80
    );
    const arrMatch = rawTerms.match(/\[[\s\S]*\]/);
    if (arrMatch) {
      searchTerms = JSON.parse(arrMatch[0]).filter((s: any) => typeof s === 'string' && s.length >= 3);
    }
  } catch {}

  if (searchTerms.length === 0) {
    const stopWords = new Set([
      'remove', 'replace', 'update', 'change', 'delete', 'button',
      'continue', 'with', 'inside', 'where', 'calls', 'file',
      'code', 'edit', 'please', 'this', 'that', 'from', 'only',
    ]);
    searchTerms = (instructions.match(/[A-Za-z0-9_]{4,}/g) || []).filter(
      (w) => !stopWords.has(w.toLowerCase())
    );
  }

  const hitIndices: number[] = [];
  for (let i = 0; i < lines.length; i++) {
    const lower = lines[i].toLowerCase();
    if (searchTerms.some((term) => lower.includes(term.toLowerCase()))) {
      if (hitIndices.every((prev) => Math.abs(prev - i) > 45)) {
        hitIndices.push(i);
        if (hitIndices.length >= 3) break;
      }
    }
  }

  if (hitIndices.length === 0) {
    hitIndices.push(Math.floor(lines.length / 2));
  }

  return hitIndices
    .map((hit) => {
      const start = Math.max(0, hit - 25);
      const end = Math.min(lines.length, hit + 35);
      return `// --- Section around line ${hit + 1} ---\n` + lines.slice(start, end).join('\n');
    })
    .join('\n\n');
}
async function buildRollingMemoryMessages(
  messages: Array<{ role: string; content: any }>,
  latestInstructions: string
): Promise<Array<{ role: string; content: string }>> {
  const normalized: Array<{ role: string; content: string }> = [];
  for (const m of messages) {
    const raw = extractText(m.content);
    const content = raw.length > 8000 ? await locateRelevantWindows(raw, latestInstructions) : raw;
    normalized.push({ role: m.role, content });
  }

  if (normalized.length <= 4) {
    return normalized;
  }

  const olderTurns = normalized.slice(0, -3);
  const recentTurns = normalized.slice(-3);

  const olderTranscript = olderTurns
    .map((m) => `${m.role.toUpperCase()}: ${m.content.slice(0, 1200)}`)
    .join('\n')
    .slice(0, 6000);

  try {
    const memorySummary = await callStudioXModel(
      [
        {
          role: 'system',
          content:
            'Compress the following past conversation into concise bullet points preserving all user goals, file paths, decisions, and technical facts. Max 250 words.',
        },
        { role: 'user', content: olderTranscript },
      ],
      0.1,
      400
    );

    return [
      {
        role: 'system',
        content: `Rolling Memory of earlier conversation:\n${memorySummary}`,
      },
      ...recentTurns,
    ];
  } catch {
    return recentTurns;
  }
}

async function githubOmniFile(
  action: 'read' | 'write',
  filePath: string,
  newContent?: string,
  commitMessage?: string
): Promise<{ content: string; sha: string; commitUrl?: string }> {
  const token = (process.env.GITHUB_TOKEN || '').trim();
  if (!token) throw new Error('GITHUB_TOKEN is missing in Vercel.');

  const cleanPath = filePath.replace(/^\/+/, '');
  const baseApi = ['https://github.com', 'repos', GITHUB_OWNER, GITHUB_REPO, 'contents', cleanPath].join('/');

  const getRes = await fetch(`${baseApi}?ref=${GITHUB_BRANCH}`, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
    },
  });

  if (!getRes.ok) {
    throw new Error(`GitHub read failed (${getRes.status}): ${await getRes.text()}`);
  }

  const fileData = await getRes.json();
  const decodedContent = Buffer.from(fileData.content || '', 'base64').toString('utf8');

  if (action === 'read') {
    return { content: decodedContent, sha: fileData.sha };
  }

  const putRes = await fetch(baseApi, {
    method: 'PUT',
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'Content-Type': 'application/json',
      'X-GitHub-Api-Version': '2022-11-28',
    },
    body: JSON.stringify({
      message: commitMessage || `Studio X update: ${cleanPath}`,
      content: Buffer.from(newContent || '', 'utf8').toString('base64'),
      sha: fileData.sha,
      branch: GITHUB_BRANCH,
    }),
  });

  if (!putRes.ok) {
    throw new Error(`GitHub commit failed (${putRes.status}): ${await putRes.text()}`);
  }

  const putData = await putRes.json();
  return {
    content: newContent || '',
    sha: putData.content?.sha || fileData.sha,
    commitUrl: putData.commit?.html_url,
  };
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method === 'OPTIONS') {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'POST, GET, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    return res.status(200).end();
  }

  if (req.method !== 'POST') {
    return res.status(200).json({ ok: true, service: 'Studio X API (Auto-Locator + Rolling Memory)' });
  }

  try {
    const body = typeof req.body === 'string' ? JSON.parse(req.body) : req.body || {};
    const incomingMessages: Array<{ role: string; content: any }> = Array.isArray(body.messages)
      ? body.messages
      : body.prompt
      ? [{ role: 'user', content: String(body.prompt) }]
      : [];

    const lastMessage = incomingMessages[incomingMessages.length - 1];
    const lastText = extractText(lastMessage?.content).trim();

    if (!lastText) {
      return res.status(400).json({ error: 'Empty prompt received.' });
    }

    const readMatch = lastText.match(/(?:^|\n)\/read\s+(\S+)/i);
    if (readMatch) {
      const filePath = readMatch[1];
      const file = await githubOmniFile('read', filePath);
      return res.json({
        text: `📄 **\`${filePath}\`** (${file.content.split('\n').length} lines)\n\n\`\`\`tsx\n${file.content.slice(0, 6000)}\n\`\`\``,
        model: DEFAULT_MODEL,
      });
    }

    const fixMatch = lastText.match(/(?:^|\n)\/fix\s+(\S+)\s+([\s\S]+)/i);
    if (fixMatch) {
      const [, filePath, instructions] = fixMatch;
      const existing = await githubOmniFile('read', filePath);
      const snippetToSend = await locateRelevantWindows(existing.content, instructions);

      const patchRaw = await callStudioXModel(
        [
          {
            role: 'system',
            content:
              'You are an expert TypeScript/React engineer. Output ONLY a JSON object with a "patches" array of objects, each having "search" (exact verbatim lines from the snippet to replace, including indentation) and "replace" (the updated lines). Do not output markdown or extra text.',
          },
          {
            role: 'user',
            content: `File: ${filePath}\nInstructions: ${instructions}\n\nRelevant code sections:\n${snippetToSend}`,
          },
        ],
        0.1,
        2048
      );

      const jsonMatch = patchRaw.match(/\{[\s\S]*\}/);
      if (!jsonMatch) {
        return res.status(400).json({ error: 'Model did not return valid patch JSON. Try narrower instructions.' });
      }

      const parsed = JSON.parse(jsonMatch[0]);
      const patchList: Array<{ search: string; replace: string }> = Array.isArray(parsed.patches)
        ? parsed.patches
        : parsed.search
        ? [{ search: parsed.search, replace: parsed.replace ?? '' }]
        : [];

      let updatedCode = existing.content;
      let appliedCount = 0;

      for (const p of patchList) {
        if (p.search && updatedCode.includes(p.search)) {
          updatedCode = updatedCode.replace(p.search, p.replace ?? '');
          appliedCount++;
        }
      }

      if (appliedCount === 0) {
        return res.status(400).json({ error: 'Could not match target lines in file. Try describing the target function or button text.' });
      }

      const committed = await githubOmniFile(
        'write',
        filePath,
        updatedCode,
        `Studio X Auto-Patch (${appliedCount} edit${appliedCount > 1 ? 's' : ''}): ${instructions.slice(0, 50)}`
      );

      return res.json({
        text: `✅ **Auto-Located & Patched \`${filePath}\` (${appliedCount} section${appliedCount > 1 ? 's' : ''})!**\n- **Commit:** ${committed.commitUrl}\n- Vercel will auto-deploy \`omnilabs.name.ng\` in ~30 seconds.`,
        model: DEFAULT_MODEL,
      });
    }

    const memoryMessages = await buildRollingMemoryMessages(incomingMessages, lastText);
    const reply = await callStudioXModel(memoryMessages, 0.2, 2048);
    return res.json({ text: reply, model: DEFAULT_MODEL });
  } catch (err: any) {
    return res.status(500).json({ error: err?.message || 'Studio X internal error.' });
  }
}
