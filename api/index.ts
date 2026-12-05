import express from 'express';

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

export default app;
