require('dotenv').config();
const express = require('express');
const session = require('express-session');
const { google } = require('googleapis');
const Anthropic = require('@anthropic-ai/sdk');

const app = express();
const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

app.use(express.json());
app.use(express.static('public'));
app.use(session({
  secret: process.env.SESSION_SECRET || 'morning-switch-dev-secret',
  resave: false,
  saveUninitialized: false,
  cookie: { maxAge: 24 * 60 * 60 * 1000 }
}));

const REDIRECT_URI = process.env.REDIRECT_URI || 'http://localhost:3000/auth/google/callback';
const SCOPES = ['https://www.googleapis.com/auth/calendar.events'];

function createOAuthClient() {
  return new google.auth.OAuth2(
    process.env.GOOGLE_CLIENT_ID,
    process.env.GOOGLE_CLIENT_SECRET,
    REDIRECT_URI
  );
}

// ── Google OAuth ──────────────────────────────────────────────────────────────

app.get('/auth/google', (req, res) => {
  const auth = createOAuthClient();
  const url = auth.generateAuthUrl({
    access_type: 'offline',
    scope: SCOPES,
    prompt: 'consent'
  });
  res.redirect(url);
});

app.get('/auth/google/callback', async (req, res) => {
  try {
    const auth = createOAuthClient();
    const { tokens } = await auth.getToken(req.query.code);
    req.session.tokens = tokens;
    res.redirect('/');
  } catch (err) {
    console.error('OAuth error:', err.message);
    res.redirect('/?error=auth_failed');
  }
});

app.post('/auth/logout', (req, res) => {
  req.session.destroy();
  res.json({ ok: true });
});

// ── API ───────────────────────────────────────────────────────────────────────

app.get('/api/status', (req, res) => {
  res.json({ authenticated: !!req.session.tokens });
});

// テキストから予定を抽出
app.post('/api/parse', async (req, res) => {
  const { text } = req.body;
  if (!text?.trim()) {
    return res.status(400).json({ error: 'テキストを入力してください' });
  }

  const now = new Date();
  const todayStr = now.toLocaleDateString('ja-JP', {
    timeZone: 'Asia/Tokyo',
    year: 'numeric', month: 'long', day: 'numeric', weekday: 'long'
  });

  try {
    const response = await anthropic.messages.create({
      model: 'claude-haiku-4-5-20251001',
      max_tokens: 2048,
      tools: [{
        name: 'extract_events',
        description: 'テキストから予定情報をすべて抽出する',
        input_schema: {
          type: 'object',
          properties: {
            events: {
              type: 'array',
              description: '抽出された予定のリスト（予定がなければ空配列）',
              items: {
                type: 'object',
                properties: {
                  summary:     { type: 'string', description: 'イベントタイトル' },
                  startTime:   { type: 'string', description: 'ISO 8601開始日時、Asia/Tokyoタイムゾーン (例: 2026-05-23T10:00:00+09:00)' },
                  endTime:     { type: 'string', description: 'ISO 8601終了日時、Asia/Tokyoタイムゾーン' },
                  location:    { type: 'string', description: '場所（不明な場合は空文字）' },
                  description: { type: 'string', description: '詳細・メモ（不明な場合は空文字）' }
                },
                required: ['summary', 'startTime', 'endTime']
              }
            }
          },
          required: ['events']
        }
      }],
      tool_choice: { type: 'tool', name: 'extract_events' },
      messages: [{
        role: 'user',
        content: `以下のテキストから予定・スケジュール情報をすべて抽出してください。

今日: ${todayStr}
タイムゾーン: Asia/Tokyo (JST, UTC+9)

テキスト:
"""
${text}
"""

抽出ルール:
- 日時はすべて Asia/Tokyo (JST) として ISO 8601形式 (+09:00 付き) で出力
- 終了時刻の記載がない場合は開始時刻の1時間後を設定
- 「明日」「来週月曜」などの相対表現は今日の日付を基準に変換
- 時刻の記載がなく終日イベントと思われる場合も、その日の 09:00〜10:00 JST として出力
- 予定情報がまったくない場合は events を空配列にする`
      }]
    });

    const toolUse = response.content.find(c => c.type === 'tool_use');
    const events = toolUse?.input?.events ?? [];
    res.json({ events });
  } catch (err) {
    console.error('Parse error:', err);
    res.status(500).json({ error: `解析エラー: ${err.message}` });
  }
});

// Googleカレンダーにイベントを1件作成
app.post('/api/events', async (req, res) => {
  if (!req.session.tokens) {
    return res.status(401).json({ error: 'Googleログインが必要です' });
  }

  const { event } = req.body;
  if (!event?.summary || !event?.startTime || !event?.endTime) {
    return res.status(400).json({ error: '必須フィールドが不足しています (summary, startTime, endTime)' });
  }

  try {
    const auth = createOAuthClient();
    auth.setCredentials(req.session.tokens);

    const calendar = google.calendar({ version: 'v3', auth });
    const result = await calendar.events.insert({
      calendarId: 'primary',
      resource: {
        summary: event.summary,
        start: { dateTime: event.startTime, timeZone: 'Asia/Tokyo' },
        end:   { dateTime: event.endTime,   timeZone: 'Asia/Tokyo' },
        ...(event.location    && { location:    event.location }),
        ...(event.description && { description: event.description })
      }
    });

    // トークンが更新されていたらセッションに保存
    if (auth.credentials) req.session.tokens = auth.credentials;

    res.json({
      success: true,
      id:   result.data.id,
      link: result.data.htmlLink
    });
  } catch (err) {
    console.error('Create event error:', err);
    res.status(500).json({ error: `カレンダー追加エラー: ${err.message}` });
  }
});

// ── Start ─────────────────────────────────────────────────────────────────────

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`サーバー起動: http://localhost:${PORT}`);
});
