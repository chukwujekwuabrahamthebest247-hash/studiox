import express from 'express';
import { ImapFlow } from 'imapflow';

const DEFAULT_MODEL = process.env.OPENAI_MODEL || 'studio-x-ai';

type ContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string } };

const app = express();
app.use(express.json({ limit: '25mb' }));

app.get('/api/gemini/status', (_req, res) => {
  res.json({
    configured: Boolean(process.env.OPENAI_BASE_URL),
    defaultModel: DEFAULT_MODEL,
    gmailConfigured: Boolean(process.env.GMAIL_USER && process.env.GMAIL_APP_PASSWORD),
    githubConfigured: Boolean(process.env.GITHUB_TOKEN),
    models: [
      { id: DEFAULT_MODEL, name: 'Qwen3-VL 4B (Vision + Code)', badge: 'Active' },
    ],
  });
});

app.post('/api/gemini/chat', async (req, res) => {
  try {
    const baseUrl = process.env.OPENAI_BASE_URL?.replace(/\/+$/, '');
    if (!baseUrl) {
      res.status(500).json({ error: 'OPENAI_BASE_URL is missing in Vercel Environment Variables.' });
      return;
    }

    const { systemPrompt, messages, temperature } = req.body;
    const formatted: Array<{ role: string; content: string | ContentPart[] }> = [];

    if (systemPrompt?.trim()) {
      formatted.push({ role: 'system', content: systemPrompt.trim() });
    }

    for (const msg of messages || []) {
      if (typeof msg.content === 'string') {
        if (msg.content.trim()) {
          formatted.push({ role: msg.role, content: msg.content });
        }
      } else if (Array.isArray(msg.content)) {
        const parts: ContentPart[] = [];
        for (const item of msg.content) {
          if (item.type === 'text' && item.text?.trim()) {
            parts.push({ type: 'text', text: item.text });
          } else if (item.type === 'image_url' && item.image_url?.url) {
            parts.push({ type: 'image_url', image_url: { url: item.image_url.url } });
          }
        }
        if (parts.length > 0) {
          formatted.push({ role: msg.role, content: parts });
        }
      }
    }

    const response = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${process.env.OPENAI_API_KEY || 'sk-no-key-required'}`,
        'Bypass-Tunnel-Reminder': 'true',
      },
      body: JSON.stringify({
        model: DEFAULT_MODEL,
        messages: formatted,
        temperature: typeof temperature === 'number' ? temperature : 0.6,
        max_tokens: 4096,
      }),
    });

    if (!response.ok) {
      const errText = await response.text();
      res.status(response.status).json({ error: `Studio X AI server error (${response.status}): ${errText}` });
      return;
    }

    const data = await response.json();
    const text = data?.choices?.[0]?.message?.content ?? '';

    if (!text.trim()) {
      res.status(502).json({ error: 'Studio X AI model returned an empty response.' });
      return;
    }

    res.json({ text, model: DEFAULT_MODEL });
  } catch (err: any) {
    res.status(500).json({ error: err?.message || 'Failed to reach Studio X AI server.' });
  }
});

// Read latest Gmail OTP verification code or link
app.post('/api/read-otp', async (_req, res) => {
  try {
    const user = process.env.GMAIL_USER;
    const pass = process.env.GMAIL_APP_PASSWORD;
    if (!user || !pass) {
      res.status(500).json({ error: 'GMAIL_USER or GMAIL_APP_PASSWORD is missing in Vercel.' });
      return;
    }

    const client = new ImapFlow({
      host: 'https://gmail.com',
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
      const otpMatch = raw.match(/\b(\d{6})\b/);
      const linkMatch = raw.match(/https:\/\/[^\s"<>]+(verify|confirm|auth|callback)[^\s"<>]*/i);

      res.json({
        subject: msg.envelope?.subject || '',
        from: msg.envelope?.from?.[0]?.address || '',
        otpCode: otpMatch ? otpMatch[1] : null,
        verifyLink: linkMatch ? linkMatch[0] : null,
      });
    } finally {
      lock.release();
      await client.logout();
    }
  } catch (err: any) {
    res.status(500).json({ error: err?.message || 'Failed to read Gmail inbox.' });
  }
});

// Read or write files directly in omniagent-app on GitHub
app.post('/api/github-file', async (req, res) => {
  try {
    const token = process.env.GITHUB_TOKEN;
    if (!token) {
      res.status(500).json({ error: 'GITHUB_TOKEN is missing in Vercel.' });
      return;
    }

    const { action, filePath, newContent, commitMessage } = req.body as {
      action: 'read' | 'write';
      filePath: string;
      newContent?: string;
      commitMessage?: string;
    };

    const apiUrl = `https://github.com{filePath}`;
    const headers = {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'User-Agent': 'StudioX-AutoFix',
    };

    const getRes = await fetch(apiUrl, { headers });
    const fileData = await getRes.json();

    if (action === 'read') {
      if (!getRes.ok) {
        res.status(getRes.status).json({ error: fileData.message || 'File not found' });
        return;
      }
      const decoded = Buffer.from(fileData.content, 'base64').toString('utf8');
      res.json({ path: filePath, sha: fileData.sha, content: decoded });
      return;
    }

    if (action === 'write') {
      if (!newContent) {
        res.status(400).json({ error: 'newContent is required for write action.' });
        return;
      }
      const putRes = await fetch(apiUrl, {
        method: 'PUT',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          message: commitMessage || `Studio X Auto-Fix: update ${filePath}`,
          content: Buffer.from(newContent, 'utf8').toString('base64'),
          ...(fileData?.sha ? { sha: fileData.sha } : {}),
        }),
      });
      const putData = await putRes.json();
      if (!putRes.ok) {
        res.status(putRes.status).json({ error: putData.message || 'Failed to commit file' });
        return;
      }
      res.json({ ok: true, commitUrl: putData.commit?.html_url });
    }
  } catch (err: any) {
    res.status(500).json({ error: err?.message || 'GitHub API error' });
  }
});

export default app;
