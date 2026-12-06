import express from 'express';
import { ImapFlow } from 'imapflow';

const DEFAULT_MODEL = (process.env.OPENAI_MODEL || 'studio-x-ai').trim();

type ContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string } };

const app = express();
app.use(express.json({ limit: '25mb' }));

async function readLatestGmailOtp() {
  const user = process.env.GMAIL_USER?.trim();
  const pass = process.env.GMAIL_APP_PASSWORD?.replace(/\s+/g, '');
  if (!user || !pass) {
    throw new Error('GMAIL_USER or GMAIL_APP_PASSWORD is missing in Vercel.');
  }

  const client = new ImapFlow({
    host: 'imap.' + 'gmail' + '.com',
    port: 993,
    secure: true,
    auth: { user, pass },
    logger: false,
  });

  await client.connect();
  const lock = await client.getMailboxLock('INBOX');
  try {
    const msg = await client.fetchOne('*', { envelope: true, source: true });
    const raw = msg.source.toString('utf8');
    const subj = msg.envelope?.subject || '';
    const otpMatch = subj.match(/\b(\d{6})\b/) || raw.match(/(?<!#)\b(\d{6})\b/);
    const linkMatch = raw.match(/https:\/\/[^\s"<>]+(verify|confirm|auth|callback)[^\s"<>]*/i);

    return {
      subject: subj,
      from: msg.envelope?.from?.[0]?.address || '',
      otpCode: otpMatch ? otpMatch[1] : null,
      verifyLink: linkMatch ? linkMatch[0] : null,
    };
  } finally {
    lock.release();
    await client.logout();
  }
}

async function githubOmniFile(
  action: 'read' | 'write',
  filePath: string,
  newContent?: string,
  commitMessage?: string
) {
  const token = process.env.GITHUB_TOKEN?.replace(/[\r\n\s]+/g, '');
  if (!token) {
    throw new Error('GITHUB_TOKEN is missing in Vercel.');
  }

  const cleanPath = filePath.replace(/^\/+/, '');
  const ghHost = 'api.' + 'github' + '.com';
  const apiUrl = `https://${ghHost}/repos/chukwujekwuabrahamthebest247-hash/omniagent-app/contents/${cleanPath}`;

  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github+json',
    'User-Agent': 'StudioX-AutoFix',
  };

  const getRes = await fetch(apiUrl, { headers });
  const fileData = await getRes.json();

  if (action === 'read') {
    if (!getRes.ok) throw new Error(fileData.message || `File not found: ${cleanPath}`);
    const decoded = Buffer.from(fileData.content, 'base64').toString('utf8');
    return { path: cleanPath, sha: fileData.sha, content: decoded };
  }

  const putRes = await fetch(apiUrl, {
    method: 'PUT',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      message: commitMessage || `Studio X Auto-Fix: update ${cleanPath}`,
      content: Buffer.from(newContent || '', 'utf8').toString('base64'),
      ...(fileData?.sha ? { sha: fileData.sha } : {}),
    }),
  });
  const putData = await putRes.json();
  if (!putRes.ok) throw new Error(putData.message || `Failed to commit ${cleanPath}`);
  return { ok: true, commitUrl: putData.commit?.html_url };
}
async function callStudioXModel(
  messages: Array<{ role: string; content: string | ContentPart[] }>,
  temperature = 0.5
) {
  const baseUrl = process.env.OPENAI_BASE_URL?.trim().replace(/\/+$/, '');
  if (!baseUrl) {
    throw new Error('OPENAI_BASE_URL is missing in Vercel Environment Variables.');
  }

  const response = await fetch(`${baseUrl}/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${(process.env.OPENAI_API_KEY || 'sk-no-key-required').trim()}`,
      'Bypass-Tunnel-Reminder': 'true',
    },
    body: JSON.stringify({
      model: DEFAULT_MODEL,
      messages,
      temperature,
      max_tokens: 4096,
    }),
  });

  if (!response.ok) {
    const errText = await response.text();
    throw new Error(`Studio X AI server error (${response.status}): ${errText}`);
  }

  const data = await response.json();
  return data?.choices?.[0]?.message?.content ?? '';
}

app.get('/api/gemini/status', (_req, res) => {
  res.json({
    configured: Boolean(process.env.OPENAI_BASE_URL?.trim()),
    defaultModel: DEFAULT_MODEL,
    gmailConfigured: Boolean(process.env.GMAIL_USER?.trim() && process.env.GMAIL_APP_PASSWORD?.trim()),
    githubConfigured: Boolean(process.env.GITHUB_TOKEN?.trim()),
    models: [
      { id: DEFAULT_MODEL, name: 'Qwen3-VL 4B (Vision + Code + AutoFix)', badge: 'Active' },
    ],
  });
});

app.post('/api/gemini/chat', async (req, res) => {
  try {
    const { systemPrompt, messages, temperature } = req.body;
    const lastMsg = Array.isArray(messages) ? messages[messages.length - 1] : null;
    const lastText =
      typeof lastMsg?.content === 'string'
        ? lastMsg.content.trim()
        : Array.isArray(lastMsg?.content)
        ? lastMsg.content
            .filter((i: any) => i.type === 'text')
            .map((i: any) => i.text)
            .join('\n')
            .trim()
        : '';

    // 1. /otp -> Read latest Gmail verification code/link
    if (/^\/otp\b/i.test(lastText)) {
      const otp = await readLatestGmailOtp();
      res.json({
        text: `**Latest Gmail Verification Email**\n- **From:** ${otp.from}\n- **Subject:** ${otp.subject}\n- **OTP Code:** \`${otp.otpCode || 'None found'}\`\n- **Verify Link:** ${otp.verifyLink || 'None found'}`,
        model: DEFAULT_MODEL,
      });
      return;
    }

    // 2. /read <path> -> Read file from omniagent-app
    const readMatch = lastText.match(/^\/read\s+(\S+)/i);
    if (readMatch) {
      const file = await githubOmniFile('read', readMatch[1]);
      res.json({
        text: `### \`${file.path}\` (from \`omniagent-app\`)\n\`\`\`tsx\n${file.content}\n\`\`\``,
        model: DEFAULT_MODEL,
      });
      return;
    }

    // 3. /fix <path> <instructions> -> Direct fast code fix
    const fixMatch = lastText.match(/^\/fix\s+(\S+)\s+([\s\S]+)/i);
    if (fixMatch) {
      const [, filePath, instructions] = fixMatch;
      const existing = await githubOmniFile('read', filePath);
      const fixedRaw = await callStudioXModel(
        [
          {
            role: 'system',
            content:
              'You are an expert TypeScript/React engineer. Return ONLY the complete updated file code inside a single code block with no extra commentary.',
          },
          {
            role: 'user',
            content: `File: ${filePath}\nInstructions: ${instructions}\n\nCurrent code:\n\`\`\`\n${existing.content}\n\`\`\``,
          },
        ],
        0.2
      );

      const codeMatch = fixedRaw.match(/```[a-zA-Z]*\n([\s\(\S\)]*?)```/);
      const cleanCode = (codeMatch ? codeMatch[1] : fixedRaw).trim();
      const committed = await githubOmniFile(
        'write',
        filePath,
        cleanCode,
        `Studio X Auto-Fix: ${instructions.slice(0, 60)}`
      );

      res.json({
        text: `✅ **Fixed & Committed \`${filePath}\` to \`omniagent-app\`!**\n- **Commit:** ${committed.commitUrl}\n- Vercel will auto-deploy \`omnilabs.name.ng\` in ~30 seconds.`,
        model: DEFAULT_MODEL,
      });
      return;
    }
    // 4. /agent OR natural bug-fix commands -> Launch Live Chrome Stream & Verified Auto-Fix
    const agentMatch = lastText.match(/^\/agent\s+([\s\S]+)/i);
    const naturalFixIntent =
      !lastText.startsWith('/') &&
      /\b(fix|repair|debug|isn't working|is not working|not working|broken)\b/i.test(lastText) &&
      /\b(site|website|omnilabs|login|sign\s*in|sign\s*up|google|github|facebook|button|page|backend|frontend|feature|checkout|tier)\b/i.test(lastText);

    if (agentMatch || naturalFixIntent) {
      const taskGoal = (agentMatch ? agentMatch[1] : lastText).trim();
      const sxToken = (process.env.STUDIOX_GITHUB_TOKEN || process.env.GITHUB_TOKEN)?.replace(/[\r\n\s]+/g, '');
      if (!sxToken) {
        res.status(500).json({ error: 'GITHUB_TOKEN is missing in Vercel Environment Variables.' });
        return;
      }

      const ghHost = 'api.' + 'github' + '.com';
      const dispatchUrl = `https://${ghHost}/repos/chukwujekwuabrahamthebest247-hash/studiox/actions/workflows/studio-x-server.yml/dispatches`;

      const dispatchRes = await fetch(dispatchUrl, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${sxToken}`,
          Accept: 'application/vnd.github+json',
          'Content-Type': 'application/json',
          'User-Agent': 'StudioX-Agent-Launcher',
        },
        body: JSON.stringify({
          ref: 'main',
          inputs: {
            target_url: 'https://omnilabs.name.ng',
            task_prompt: `Identity: chukwujekwuabrahamthebest247@gmail.com. You MUST inspect the omniagent-app code using gh_read, commit the fix using gh_write, run reload_and_verify, and visually verify on Chrome before returning done. Task: ${taskGoal}`,
            session_minutes: '60',
          },
        }),
      });

      if (!dispatchRes.ok) {
        const errTxt = await dispatchRes.text();
        res.status(dispatchRes.status).json({ error: `Failed to launch Live Chrome Agent: ${errTxt}` });
        return;
      }

      const actionsUrl = 'https://' + 'github' + '.com/chukwujekwuabrahamthebest247-hash/studiox/actions';
      res.json({
        text: `🛠️ **Live Chrome Vision & Verified Auto-Fix Started!**\n- **Mission:** ${taskGoal}\n- **1. Watch Live Stream & Progress:** [Open Studio X Actions Runner](${actionsUrl}) -> tap the top running job -> tap the \`trycloudflare.com\` stream link (ready ~2 mins after launch).\n- **2. Automatic Verification:** \`Qwen3-VL-4B\` will inspect \`omniagent-app\`, commit the fix, wait for Vercel deploy, hard-reload Chrome, and verify the live screen before finishing.`,
        model: DEFAULT_MODEL,
      });
      return;
    }

    // 5. Normal Vision + Code Chat
    const formatted: Array<{ role: string; content: string | ContentPart[] }> = [];
    if (systemPrompt?.trim()) {
      formatted.push({ role: 'system', content: systemPrompt.trim() });
    }

    for (const msg of messages || []) {
      if (typeof msg.content === 'string') {
        if (msg.content.trim()) formatted.push({ role: msg.role, content: msg.content });
      } else if (Array.isArray(msg.content)) {
        const parts: ContentPart[] = [];
        for (const item of msg.content) {
          if (item.type === 'text' && item.text?.trim()) parts.push({ type: 'text', text: item.text });
          else if (item.type === 'image_url' && item.image_url?.url)
            parts.push({ type: 'image_url', image_url: { url: item.image_url.url } });
        }
        if (parts.length > 0) formatted.push({ role: msg.role, content: parts });
      }
    }

    const text = await callStudioXModel(formatted, typeof temperature === 'number' ? temperature : 0.6);
    if (!text.trim()) {
      res.status(502).json({ error: 'Studio X AI model returned an empty response.' });
      return;
    }

    res.json({ text, model: DEFAULT_MODEL });
  } catch (err: any) {
    res.status(500).json({ error: err?.message || 'Studio X server error.' });
  }
});

export default app;
