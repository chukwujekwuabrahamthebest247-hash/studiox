import type { VercelRequest, VercelResponse } from '@vercel/node';

const GITHUB_OWNER = 'chukwujekwuabrahamthebest247-hash';
const GITHUB_REPO = 'omniagent-app';
const GITHUB_BRANCH = 'main';

const OPENAI_BASE_URL = (process.env.OPENAI_BASE_URL || '').replace(/\/+$/, '');
const OPENAI_API_KEY = process.env.OPENAI_API_KEY || 'studiox-local';
const DEFAULT_MODEL = process.env.STUDIOX_MODEL || 'qwen3-vl-4b';

async function githubOmniFile(
  action: 'read' | 'write',
  filePath: string,
  newContent?: string,
  commitMessage?: string
): Promise<{ content: string; sha: string; commitUrl?: string }> {
  const token = (process.env.GITHUB_TOKEN || '').trim();
  if (!token) {
    throw new Error('GITHUB_TOKEN is missing in Vercel.');
  }

  const cleanPath = filePath.replace(/^\/+/, '');
  const apiUrl = `https://github.com{GITHUB_OWNER}/${GITHUB_REPO}/contents/${cleanPath}?ref=${GITHUB_BRANCH}`;

  const getRes = await fetch(apiUrl, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
    },
  });

  if (!getRes.ok) {
    const errText = await getRes.text();
    throw new Error(`GitHub read failed (${getRes.status}): ${errText}`);
  }

  const fileData = await getRes.json();
  const decodedContent = Buffer.from(fileData.content || '', 'base64').toString('utf8');

  if (action === 'read') {
    return { content: decodedContent, sha: fileData.sha };
  }

  const putUrl = `https://github.com{GITHUB_OWNER}/${GITHUB_REPO}/contents/${cleanPath}`;
  const putRes = await fetch(putUrl, {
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
    const errText = await putRes.text();
    throw new Error(`GitHub commit failed (${putRes.status}): ${errText}`);
  }

  const putData = await putRes.json();
  return {
    content: newContent || '',
    sha: putData.content?.sha || fileData.sha,
    commitUrl: putData.commit?.html_url,
  };
}

async function callStudioXModel(
  messages: Array<{ role: string; content: string }>,
  temperature = 0.2
): Promise<string> {
  if (!OPENAI_BASE_URL) {
    throw new Error('OPENAI_BASE_URL is missing in Vercel.');
  }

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
      max_tokens: 2048,
    }),
  });

  if (!response.ok) {
    const errBody = await response.text();
    throw new Error(`Studio X AI server error (${response.status}): ${errBody}`);
  }

  const data = await response.json();
  return data.choices?.[0]?.message?.content || '';
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method === 'OPTIONS') {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'POST, GET, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    return res.status(200).end();
  }

  if (req.method !== 'POST') {
    return res.status(200).json({ ok: true, service: 'Studio X API' });
  }

  try {
    const body = typeof req.body === 'string' ? JSON.parse(req.body) : req.body || {};
    const incomingMessages: Array<{ role: string; content: string }> = Array.isArray(body.messages)
      ? body.messages
      : body.prompt
      ? [{ role: 'user', content: String(body.prompt) }]
      : [];

    const lastMessage = incomingMessages[incomingMessages.length - 1];
    const lastText = String(lastMessage?.content || '').trim();

    if (!lastText) {
      return res.status(400).json({ error: 'Empty prompt received.' });
    }

    // 1. /read <path>
    const readMatch = lastText.match(/^\/read\s+(\S+)/i);
    if (readMatch) {
      const filePath = readMatch[1];
      const file = await githubOmniFile('read', filePath);
      return res.json({
        text: `📄 **\`${filePath}\`** (${file.content.split('\n').length} lines)\n\n\`\`\`tsx\n${file.content.slice(0, 6000)}\n\`\`\``,
        model: DEFAULT_MODEL,
      });
    }

    // 2. /fix <path> <instructions> -> Line-Range & Keyword Sliced Patch
    const fixMatch = lastText.match(/^\/fix\s+(\S+)\s+([\s\S]+)/i);
    if (fixMatch) {
      const [, filePath, instructions] = fixMatch;
      const existing = await githubOmniFile('read', filePath);
      const lines = existing.content.split('\n');

      let snippetToSend = existing.content;
      const lineRangeMatch = instructions.match(/lines?\s+(\d+)\s*[-–to]+\s*(\d+)/i);

      if (lineRangeMatch) {
        const startLine = Math.max(0, parseInt(lineRangeMatch[1], 10) - 15);
        const endLine = Math.min(lines.length, parseInt(lineRangeMatch[2], 10) + 15);
        snippetToSend = lines.slice(startLine, endLine).join('\n');
      } else if (existing.content.length > 9000) {
        const stopWords = new Set(['lines', 'remove', 'replace', 'update', 'change', 'delete', 'button', 'continue', 'with', 'inside', 'where', 'calls']);
        const keywords = (instructions.match(/[A-Za-z0-9_]{4,}/g) || []).filter(
          (w) => !stopWords.has(w.toLowerCase())
        );
        let hitLine = lines.findIndex((l) =>
          keywords.some((kw) => l.toLowerCase().includes(kw.toLowerCase()))
        );
        if (hitLine === -1) hitLine = Math.floor(lines.length / 2);
        snippetToSend = lines
          .slice(Math.max(0, hitLine - 50), Math.min(lines.length, hitLine + 90))
          .join('\n');
      }

      const patchRaw = await callStudioXModel(
        [
          {
            role: 'system',
            content:
              'You are an expert TypeScript/React engineer. Output ONLY a JSON object with two string keys: "search" (exact verbatim lines from the snippet to replace, including indentation) and "replace" (the updated lines). Do not output markdown or extra text.',
          },
          {
            role: 'user',
            content: `File: ${filePath}\nInstructions: ${instructions}\n\nCode snippet:\n${snippetToSend}`,
          },
        ],
        0.1
      );

      const jsonMatch = patchRaw.match(/\{[\s\S]*\}/);
      if (!jsonMatch) {
        return res.status(400).json({ error: 'Model did not return valid patch JSON. Try narrower instructions.' });
      }

      const { search, replace } = JSON.parse(jsonMatch[0]);
      if (!search || !existing.content.includes(search)) {
        return res.status(400).json({ error: 'Could not match target lines in file. Check the line range.' });
      }

      const updatedCode = existing.content.replace(search, replace);
      const committed = await githubOmniFile(
        'write',
        filePath,
        updatedCode,
        `Studio X Patch: ${instructions.slice(0, 60)}`
      );

      return res.json({
        text: `✅ **Patched & Committed \`${filePath}\` to \`${GITHUB_REPO}\`!**\n- **Commit:** ${committed.commitUrl}\n- Vercel will auto-deploy \`omnilabs.name.ng\` in ~30 seconds.`,
        model: DEFAULT_MODEL,
      });
    }

    // 3. Normal chat
    const reply = await callStudioXModel(incomingMessages, 0.3);
    return res.json({ text: reply, model: DEFAULT_MODEL });
  } catch (err: any) {
    return res.status(500).json({ error: err?.message || 'Studio X internal error.' });
  }
}
