require('dotenv').config();
const express = require('express');
const mongoose = require('mongoose');
const cors = require('cors');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const nodemailer = require('nodemailer');
const OpenAI = require('openai');
const auth = require('./middleware/auth');
const paymentsRouter = require('./routes/payments');
const subscriptionRouter = require('./routes/subscription');
const googleRouter = require('./routes/google');
const { hasActiveSubscription, safeEqual } = require('./services/billing');
const User = require('./models/User');
const app = express();

// Keep the raw body: Paddle webhook signatures are verified against it
app.use(express.json({ verify: (req, res, buf) => { req.rawBody = buf; } }));

app.get('/', (req, res) => {
  res.send('AstarsD Backend is live!');
});

// ============ CORS – allow your domains ============
// (The extra open `app.use(cors())` was removed: it made the allow-list below pointless.)
app.use(cors({
  origin: [
    'https://astarsd.app',
    'https://www.astarsd.app',
    'https://api.astarsd.app',
    'https://app.astarsd.app',
    'https://astarsdapp.vercel.app',
    'http://localhost:3000',   // React dev
    'http://localhost:8081',   // React Native / Expo local
    'http://localhost:19006'   // Expo web local
  ],
  credentials: true
}));

// ============ CONNECT DATABASE ============
mongoose.connect(process.env.MONGODB_URI || 'mongodb://localhost:27017/AstarsD')
  .then(() => console.log('✅ MongoDB Connected'))
  .catch(err => console.error('❌ MongoDB Error:', err));

// ============ OPENAI ============
const openai = new OpenAI({
  apiKey: process.env.OPENAI_API_KEY
});

// ============ ALL LANGUAGES ============
const SUPPORTED_LANGUAGES = {
  'en-US': { name: 'English (US)', code: 'en-US', flag: '🇺🇸' },
  'en-GB': { name: 'English (UK)', code: 'en-GB', flag: '🇬🇧' },
  'it': { name: 'Italiano', code: 'it', flag: '🇮🇹' },
  'de': { name: 'Deutsch', code: 'de', flag: '🇩🇪' },
  'fr': { name: 'Français', code: 'fr', flag: '🇫🇷' },
  'es': { name: 'Español', code: 'es', flag: '🇪🇸' },
  'sq': { name: 'Shqip', code: 'sq', flag: '🇦🇱' },
  'bs': { name: 'Bosanski', code: 'bs', flag: '🇧🇦' },
  'hr': { name: 'Hrvatski', code: 'hr', flag: '🇭🇷' },
  'sr': { name: 'Srpski', code: 'sr', flag: '🇷🇸' },
  'mk': { name: 'Македонски', code: 'mk', flag: '🇲🇰' },
};

const LANGUAGE_PROMPTS = {
  'en-US': 'Write the reply in American English.',
  'en-GB': 'Write the reply in British English, using British spelling.',
  'it': 'Scrivi la risposta in Italiano. Address the customer formally with "Lei" (never "tu") and speak as the business with "noi". Use correct, natural Italian words (for example "spesa minima", not "minimo speso").',
  'de': 'Schreibe die Antwort auf Deutsch. Address the customer formally with "Sie". Use "wir" as the subject (for example "Wir freuen uns, dass ..."); never make a dish or drink the subject of "freut uns".',
  'fr': 'Écris la réponse en Français. Address the customer only with "vous" (never "tu") and speak as the business only with "nous" (never "on"). Never put a space before a full stop or a comma.',
  'es': 'Escribe la respuesta en Español. Address the customer formally with "usted" (never "tú" and never "ustedes"), and speak as the business with "nosotros" forms. Use correct noun genders (for example "nuestro affogato") and Spanish words, not English words such as "toppings".',
  'sq': 'Shkruani përgjigjen në Shqip. Address the customer formally with "ju". Speak as the business only with "ne/na" (never "unë/më"). Use Albanian words, not English words (for example "shkumë" only for the milk foam on coffee, never for beer, where you write "birra" or "birrë"; "me mish" for a meat topping). Write "shkuma" (never "shkumja") for the foam. Only if the review itself talks about the milk in coffee, write "sasia e qumështit" (never "raporti i qumështit"); otherwise do not mention milk. Keep sentences short and simple, with correct grammar and verb agreement. Do not use passive sentences. Never make a dish or drink the subject of a sentence about our feelings.',
  'bs': 'Napišite odgovor na Bosanskom. Address the customer formally with "vi/vaš" and speak as the business with "mi/naš". Keep sentences short and simple, with correct gender and case agreement. Never make a dish or drink the subject of "drago nam je".',
  'hr': 'Napišite odgovor na Hrvatskom. Address the customer formally with "vi/vaš" and speak as the business with "mi/naš". Keep sentences short and simple, with correct gender and case agreement. Never make a dish or drink the subject of "drago nam je".',
  'sr': 'Napišite odgovor na srpskom jeziku. Write ONLY in Latin script (latinica), never in Cyrillic, not even one letter. Address the customer formally with "vi/vaš" and speak as the business with "mi/naš". Keep sentences short and simple, with correct gender and case agreement. Never make a dish or drink the subject of "drago nam je". Use correct words (for example "parkiranje", not "parking"). Only if the review itself mentions the milk in coffee, write "količina mleka" (never "odnos mleka").',
  'mk': 'Напишете одговор на Македонски. Address the customer formally with "Вие/ваш" and speak as the business with "ние/наш". Keep sentences short and simple, with correct gender agreement and word order ("Се радуваме", "дека ќе"). To apologize write "Ни е жал што ..." (never "Не сме задоволни"). To invite contact write exactly "Обратете ни се директно" (never "контактирајте нè"). Always write the polite you with a capital letter: "Вие", "Ви", "Ваш", "Вашето", "Вашиот". Never make a dish or drink the subject of "ни е драго". Never say you are sorry about something the customer called fine or good. Use "беше" (not "бил") and plural verbs for plural things.',
};

// ============ EMAIL TRANSPORTER – SMTP from .env ============
const transporter = nodemailer.createTransport({
  host: process.env.SMTP_HOST || 'smtp.gmail.com',
  port: parseInt(process.env.SMTP_PORT || '587'),
  secure: process.env.SMTP_SECURE === 'true',
  auth: {
    user: process.env.EMAIL_USER,
    pass: process.env.EMAIL_PASS,
  },
});

async function sendEmail({ to, subject, html }) {
  if (process.env.RESEND_API_KEY) {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${process.env.RESEND_API_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from: process.env.EMAIL_FROM || 'AstarsD <onboarding@resend.dev>',
        to: [to],
        subject,
        html,
      }),
    });
    if (!res.ok) throw new Error(`Resend ${res.status}: ${await res.text()}`);
    return;
  }
  // Fallback: old SMTP (works on a local computer, blocked on Render free)
  await transporter.sendMail({
    from: `"AstarsD" <${process.env.EMAIL_USER}>`,
    to,
    subject,
    html,
  });
}

async function sendVerificationEmail(to, code, businessName) {
  const html = `
    <!DOCTYPE html>
    <html>
    <head>
      <style>
        body { font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px; }
        .header { background: #1A2A3A; color: white; padding: 20px; text-align: center; border-radius: 10px 10px 0 0; }
        .content { background: #f5f5f5; padding: 30px; border-radius: 0 0 10px 10px; }
        .code { font-size: 36px; font-weight: bold; color: #1A2A3A; text-align: center; padding: 20px; background: white; border-radius: 10px; margin: 20px 0; letter-spacing: 8px; }
        .footer { text-align: center; color: #999; font-size: 12px; margin-top: 20px; }
      </style>
    </head>
    <body>
      <div class="header">
        <img src="https://app.astarsd.app/email-logo.png" width="56" height="56" alt="AstarsD" style="display:block;margin:0 auto 10px;border:0;border-radius:14px"><h1 style="margin:0">AstarsD</h1>
      </div>
      <div class="content">
        <h2>Hello ${businessName || 'there'}! 👋</h2>
        <p>Thank you for signing up! Please verify your email address.</p>
        <div class="code">${code}</div>
        <p>This code expires in <strong>5 minutes</strong>.</p>
        <p>If you didn't request this, please ignore this email.</p>
      </div>
      <div class="footer">
        <p>© 2026 AstarsD. All rights reserved.</p>
      </div>
    </body>
    </html>
  `;

  await sendEmail({ to, subject: 'Verify Your Email - AstarsD', html });
}
async function sendResetEmail(to, code, businessName) {
  const html = `
    <div style="font-family:Arial,sans-serif;max-width:600px;margin:0 auto;padding:20px">
      <div style="background:#1A2A3A;color:#fff;padding:20px;text-align:center;border-radius:10px 10px 0 0">
        <img src="https://app.astarsd.app/email-logo.png" width="56" height="56" alt="AstarsD" style="display:block;margin:0 auto 10px;border:0;border-radius:14px"><h1 style="margin:0">AstarsD</h1>
      </div>
      <div style="background:#f5f5f5;padding:30px;border-radius:0 0 10px 10px">
        <h2>Hello ${businessName || 'there'},</h2>
        <p>We received a request to reset your password. Use this code:</p>
        <div style="font-size:36px;font-weight:bold;color:#1A2A3A;text-align:center;padding:20px;background:#fff;border-radius:10px;margin:20px 0;letter-spacing:8px">${code}</div>
        <p>This code expires in <strong>15 minutes</strong>.</p>
        <p>If you didn't request this, you can ignore this email. Your password won't change.</p>
      </div>
    </div>`;
  await sendEmail({ to, subject: 'Reset your password - AstarsD', html });
}
async function sendNewReviewsEmail(to, count, businessName, bizName) {
  const html = `
    <div style="font-family:Arial,sans-serif;max-width:600px;margin:0 auto;padding:20px">
      <div style="background:#1A2A3A;color:#fff;padding:20px;text-align:center;border-radius:10px 10px 0 0">
        <img src="https://app.astarsd.app/email-logo.png" width="56" height="56" alt="AstarsD" style="display:block;margin:0 auto 10px;border:0;border-radius:14px"><h1 style="margin:0">AstarsD</h1>
      </div>
      <div style="background:#f5f5f5;padding:30px;border-radius:0 0 10px 10px">
        <h2>Hello ${businessName || 'there'},</h2>
        <p>You have <strong>${count} new review${count === 1 ? '' : 's'}</strong> for <strong>${bizName}</strong> with AI replies ready for your approval.</p>
        <p style="text-align:center;margin:28px 0">
          <a href="https://app.astarsd.app" style="background:#1A2A3A;color:#fff;padding:14px 28px;border-radius:10px;text-decoration:none;font-weight:bold">Review and approve</a>
        </p>
        <p style="color:#888;font-size:12px">You can turn these emails off any time in the app: Settings, Preferences, Email notifications.</p>
      </div>
    </div>`;
  await sendEmail({ to, subject: `${count} new review${count === 1 ? '' : 's'} waiting - AstarsD`, html });
}
// ============ MODELS ============
// NOTE: add the billing fields from models/User.additions.js to your User schema.

const BusinessSchema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  name: { type: String, required: true },
  platform: { type: String, enum: ['google', 'facebook', 'yelp', 'other'], default: 'other' },
  externalId: { type: String },
  signature: { type: String, default: '' },  // optional sign-off, e.g. "Alex, Manager" (added by the code, never sent to the AI)
  accessToken: { type: String },
  googleAccount: { type: String },   // e.g. accounts/123 (set by "Connect with Google")
  googleLocation: { type: String },  // e.g. locations/456
  googleVerified: { type: Boolean, default: false },
  lastSyncedAt: { type: Date, default: null },
  createdAt: { type: Date, default: Date.now }
});
const Business = mongoose.model('Business', BusinessSchema);

const ReviewSchema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  businessId: { type: mongoose.Schema.Types.ObjectId, ref: 'Business', required: true },
  reviewerName: String,
  reviewerEmail: String,
  rating: { type: Number, min: 1, max: 5 },
  content: { type: String, required: true },
  contentLanguage: { type: String, default: 'en-US' },
  platform: { type: String, enum: ['google', 'facebook', 'yelp', 'other'], default: 'other' },
  isFake: { type: Boolean, default: false },
  fraudScore: { type: Number, default: 0 },
  status: { type: String, enum: ['pending', 'ai_draft', 'waiting_approval', 'sent', 'rejected'], default: 'pending' },
  externalReviewId: { type: String, unique: true, sparse: true },
  googleReviewName: { type: String }, // accounts/X/locations/Y/reviews/Z (needed to post a reply)
  createdAt: { type: Date, default: Date.now }
});
const Review = mongoose.model('Review', ReviewSchema);

const ReplySchema = new mongoose.Schema({
  reviewId: { type: mongoose.Schema.Types.ObjectId, ref: 'Review', required: true },
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  draft: { type: String, required: true },
  final: String,
  language: { type: String, default: 'en-US' },
  status: { type: String, enum: ['draft', 'approved', 'edited', 'sent', 'rejected'], default: 'draft' },
  approvedAt: Date,
  sentAt: Date,
  editHistory: [String],
  createdAt: { type: Date, default: Date.now }
});
const Reply = mongoose.model('Reply', ReplySchema);

// Emails of deleted accounts. Only a scrambled (hashed) copy is kept, so the same email
// can sign up again but does not get a second free trial.
const DeletedEmail = mongoose.model('DeletedEmail', new mongoose.Schema({
  emailHash: { type: String, required: true, unique: true },
  deletedAt: { type: Date, default: Date.now }
}));
const hashEmail = (email) =>
  require('crypto')
    .createHmac('sha256', process.env.JWT_SECRET || 'secret')
    .update(String(email || '').trim().toLowerCase())
    .digest('hex');
const isDeletedEmail = async (email) => !!(await DeletedEmail.findOne({ emailHash: hashEmail(email) }));
// Free trial end date for a new account: 14 days, or already over if this email had a trial before
const newTrialEnds = async (email) =>
  (await isDeletedEmail(email))
    ? new Date(Date.now() - 1000)
    : new Date(Date.now() + 14 * 24 * 60 * 60 * 1000);

// ============ MIDDLEWARE ============

// Free-trial users can create a limited number of replies (paid users: no limit)
const TRIAL_REPLY_LIMIT = 20;
const trialLimitReached = async (user) => {
  if (hasActiveSubscription(user)) return false;
  const used = await Reply.countDocuments({ userId: user._id });
  return used >= TRIAL_REPLY_LIMIT;
};
const AI_UNAVAILABLE_MESSAGE = "We couldn't write a reply right now. Please try again in a minute.";
const TRIAL_LIMIT_MESSAGE = `You have used all ${TRIAL_REPLY_LIMIT} replies included in your free trial. Please subscribe to continue.`;

const checkAccess = async (req, res, next) => {
  const user = req.user;

  // ✅ Paid access (Paddle, App Store or Google Play) — stays valid until the paid period ends
  if (hasActiveSubscription(user)) {
    return next();
  }

  // ✅ Free users: Check if trial is still active (14 days)
  const isTrialValid = user.trialEnds && user.trialEnds > new Date();
  if (!isTrialValid) {
    return res.status(403).json({
      success: false,
      message: 'Your 14-day free trial has ended. Please subscribe to continue using AstarsD.',
      trialEnded: true
    });
  }

  // ✅ Trial is active – allow unlimited access
  next();
};

// ============ HELPER: Consistent user response ============
const getUserResponse = (user) => {
  const active = hasActiveSubscription(user);
  let subscriptionDaysLeft = 0;
  if (active && user.subscriptionEnds) {
    subscriptionDaysLeft = Math.max(0, Math.ceil((user.subscriptionEnds - new Date()) / (1000 * 60 * 60 * 24)));
  } else if (user.trialEnds) {
    subscriptionDaysLeft = Math.max(0, Math.ceil((user.trialEnds - new Date()) / (1000 * 60 * 60 * 24)));
  }
  return {
    id: user._id,
    email: user.email,
    businessName: user.businessName,
    plan: user.plan,
    isVerified: user.isVerified,
    trialEnds: user.trialEnds,
    isSubscribed: active,
    billingProvider: active ? user.billingProvider || null : null,
    cancelAtPeriodEnd: active ? !!user.cancelAtPeriodEnd : false,
    currentPeriodEnd: active ? user.subscriptionEnds || null : null,
    subscriptionDaysLeft,
    repliesUsed: user.repliesUsed,
    monthlyLimit: user.monthlyLimit,
    preferredLanguage: user.preferredLanguage,
    emailNotifications: user.emailNotifications !== false,
    replyTone: user.replyTone || 'Professional',
    replyLength: user.replyLength || 'Medium',
  };
};

// ============ SERVICES ============

// Language detection: fast local check first; if it is not sure, ask the AI to name the language.
const SUPPORTED_LANGS = ['en-US', 'en-GB', 'it', 'de', 'fr', 'es', 'sq', 'bs', 'hr', 'sr', 'mk'];
const LANG_WORDS = {
  en: 'the and were very with this that we have had not but you our great good nice food staff place would will my they love best friendly delicious coffee recommend highly clean atmosphere thanks amazing wonderful lovely always again visit'.split(' '),
  de: 'der die das und ist nicht sehr mit für war wir ich ein eine aber auch nur zu den dem von bei gut freundlich danke nett schön lecker immer wieder'.split(' '),
  fr: 'les des et est très pour avec nous vous pas une dans était bon merci accueil sur au à très toujours aussi'.split(' '),
  es: 'los las y para muy está estaba es pero por gracias bueno excelente servicio atención fue todo más también lugar siempre'.split(' '),
  it: 'il gli che molto è sono non ottimo buono grazie servizio personale cibo tutto anche della nel stato bella locale sempre'.split(' '),
  sq: 'dhe për shumë ishte nuk një që është shërbim faleminderit mirë bukur ushqim vend kemi jam nga edhe mjaft pak'.split(' '),
  bal: 'je su sam smo bilo bio bila jako vrlo hvala odlično odličan dobro dobra usluga osoblje ali što šta nije sve samo vas vaš gdje gde mnogo puno preporučujem'.split(' '),
};
const LANG_MARKERS = {
  de: /[ßäöü]/g,
  fr: /[êâîôûœ]/g,
  es: /[ñ¿¡áíóú]/g,
  it: /[òì]/g,
  sq: /ë/g,
  bal: /[ćčđšž]/g,
};
const LANG_SETS = {};
for (const k of Object.keys(LANG_WORDS)) LANG_SETS[k] = new Set(LANG_WORDS[k]);
const CYR_WORDS = {
  sr: new Set('је су сам смо било био хвала врло веома али што није сва само'.split(' ')),
  mk: new Set('е ќе не се дека многу беше беа ни со за од'.split(' ')),
};

function localDetectLanguage(text) {
  const letters = text.match(/\p{L}/gu) || [];
  if (letters.length === 0) return { lang: 'en-US', sure: true };
  const lower = text.toLowerCase();
  const cyr = (text.match(/\p{Script=Cyrillic}/gu) || []).length;
  if (cyr / letters.length > 0.5) {
    if (/[ѓќѕ]/.test(lower)) return { lang: 'mk', sure: true };
    if (/[ђћ]/.test(lower)) return { lang: 'sr', sure: true };
    const words = lower.match(/\p{L}+/gu) || [];
    let sr = 0, mk = 0;
    for (const w of words) { if (CYR_WORDS.sr.has(w)) sr++; if (CYR_WORDS.mk.has(w)) mk++; }
    if (sr >= 2 && sr > mk) return { lang: 'sr', sure: true };
    if (mk >= 2 && mk > sr) return { lang: 'mk', sure: true };
    return { lang: 'sr', sure: false };
  }
  const words = lower.match(/\p{L}+/gu) || [];
  const scores = {};
  for (const k of Object.keys(LANG_SETS)) {
    let s = 0;
    for (const w of words) if (LANG_SETS[k].has(w)) s++;
    if (LANG_MARKERS[k]) s += 2 * (lower.match(LANG_MARKERS[k]) || []).length;
    scores[k] = s;
  }
  const ranked = Object.entries(scores).sort((a, b) => b[1] - a[1]);
  const [best, bestScore] = ranked[0];
  const secondScore = ranked[1][1];
  if (bestScore === 0) return { lang: 'en-US', sure: false };
  let lang = best;
  if (best === 'bal') lang = 'hr';
  if (best === 'en') lang = /\b(colour|favourite|flavour|centre|organis\w*|recognis\w*|whilst|cosy|honour|neighbour)\b/.test(lower) ? 'en-GB' : 'en-US';
  const sure = best !== 'bal' && bestScore >= 3 && bestScore >= 2 * secondScore;
  return { lang, sure };
}

async function aiDetectLanguage(text) {
  const call = openai.chat.completions.create({
    model: 'gpt-6-luna',
    reasoning_effort: 'none',
    temperature: 0,
    max_completion_tokens: 10,
    messages: [
      { role: 'system', content: 'You identify the language of a customer review. Answer with exactly one code from this list and nothing else: en-US, en-GB, it, de, fr, es, sq (Albanian), bs (Bosnian), hr (Croatian), sr (Serbian), mk (Macedonian). If the review is in any other language, answer en-US.' },
      { role: 'user', content: text.slice(0, 600) },
    ],
  });
  const timeout = new Promise((_, reject) => setTimeout(() => reject(new Error('language detection timeout')), 8000));
  const response = await Promise.race([call, timeout]);
  const answer = (response.choices[0].message.content || '').trim();
  return SUPPORTED_LANGS.find(l => l.toLowerCase() === answer.toLowerCase()) || null;
}

async function detectLanguage(text) {
  const input = typeof text === 'string' ? text : '';
  const local = localDetectLanguage(input);
  if (local.sure) return local.lang;
  try {
    const ai = await aiDetectLanguage(input);
    if (ai) return ai;
  } catch (err) {
    console.error('AI language detection failed, using local guess:', err.message);
  }
  return local.lang;
}

const REPLY_TONES = {
  Professional: 'Use a professional, polished tone.',
  Friendly: 'Use a warm, friendly and personable tone.',
  Formal: 'Use a formal, respectful and courteous tone.',
  Casual: 'Use a relaxed, casual and conversational tone.',
};
const REPLY_LENGTHS = {
  Short: { words: 30, text: 'Keep it very short: 1 to 2 sentences, under 30 words.', tokens: 120 },
  Medium: { words: 60, text: 'Keep it concise: 2 to 4 sentences, roughly 30 to 60 words.', tokens: 220 },
  Long: { words: 100, text: 'Write a fuller reply of 4 to 6 sentences, roughly 70 to 100 words.', tokens: 320 },
};

// Adds the signature at the end of a reply:
//   <Business name>
//   Customer Service Team
const SIGNATURE_TEAM = {
  'en-US': 'Customer Service Team',
  'en-GB': 'Customer Service Team',
  'it': 'Il team del servizio clienti',
  'de': 'Ihr Kundenserviceteam',
  'fr': "L'équipe du service client",
  'es': 'El equipo de atención al cliente',
  'sq': 'Ekipi i shërbimit ndaj klientit',
  'bs': 'Tim za korisničku podršku',
  'hr': 'Tim za korisničku podršku',
  'sr': 'Tim za korisničku podršku',
  'mk': 'Тим за корисничка поддршка',
};
function withSignature(text, businessName, language = 'en-US', signature = '') {
  const name = String(businessName || '').trim();
  const team = String(signature || '').trim() || SIGNATURE_TEAM[language] || SIGNATURE_TEAM['en-US'];
  const sign = name ? `${name}\n${team}` : team;
  return `${text}\n\n${sign}`;
}

const SR_CYR_TO_LAT = { 'А':'A','Б':'B','В':'V','Г':'G','Д':'D','Ђ':'Đ','Е':'E','Ж':'Ž','З':'Z','И':'I','Ј':'J','К':'K','Л':'L','Љ':'Lj','М':'M','Н':'N','Њ':'Nj','О':'O','П':'P','Р':'R','С':'S','Т':'T','Ћ':'Ć','У':'U','Ф':'F','Х':'H','Ц':'C','Ч':'Č','Џ':'Dž','Ш':'Š','а':'a','б':'b','в':'v','г':'g','д':'d','ђ':'đ','е':'e','ж':'ž','з':'z','и':'i','ј':'j','к':'k','л':'l','љ':'lj','м':'m','н':'n','њ':'nj','о':'o','п':'p','р':'r','с':'s','т':'t','ћ':'ć','у':'u','ф':'f','х':'h','ц':'c','ч':'č','џ':'dž','ш':'š' };
function serbianToLatin(text) {
  return text.replace(/[\u0400-\u04FF]/g, ch => SR_CYR_TO_LAT[ch] !== undefined ? SR_CYR_TO_LAT[ch] : ch);
}

async function generateAIReply(reviewContent, rating, language = 'en-US', style = {}, businessName = '', signature = '') {
  try {
    const languageInstruction = LANGUAGE_PROMPTS[language] || LANGUAGE_PROMPTS['en-US'];
    const styleTone = REPLY_TONES[style.replyTone] || REPLY_TONES.Professional;
    const styleLength = REPLY_LENGTHS[style.replyLength] || REPLY_LENGTHS.Medium;
    const hasText = !!(reviewContent && String(reviewContent).trim().length > 0);
    let toneInstruction = '';
    if (!hasText) toneInstruction = 'The customer left only a star rating and no text. Write a very short, simple thank-you (1 sentence). Do not make up anything they did not say.';
    else if (rating >= 4) toneInstruction = 'This is a positive review. Show genuine appreciation and acknowledge what the customer actually enjoyed.';
    else if (rating >= 3) toneInstruction = 'This is a mixed review. Thank them for the honest feedback and acknowledge the specific points they raised.';
    else toneInstruction = 'This is a negative review. Respond with empathy and a brief, sincere apology for their experience. Do not argue, make excuses or sound defensive. Do not invite them to contact the business.';
    const prompt = `Write a reply to this ${rating}-star review as the business owner:

Review: ${hasText ? `"${reviewContent}"` : '(no text, rating only)'}

Instructions:
- ${toneInstruction}
- Respond to what the customer actually said, not just the star rating. Mention one or two specific details from the review.
- Start the reply directly with a specific detail from the review (a dish, a person, a moment). Never start with a stock phrase. These phrases are banned anywhere in the reply: "Thank you for your feedback", "Thank you for your review", "Thanks for sharing", "I appreciate your feedback", "I appreciate you taking the time", "Your feedback is important", "I'm glad to hear", "It's great to hear", "It's awesome to hear", "I'm sorry to hear", "hit the spot", "hit the mark", "means a lot", "can't wait to see you", "pleased to hear", "lovely to hear", "fantastic to hear", "sorry to learn", "Thank you for sharing your experience", "We appreciate your kind words", "take that on board". The same applies in every language: never use the local equivalent of any of these phrases (for example "we are glad to hear", "we are sorry to hear", "it is a pleasure to hear", "thank you for your feedback", "your satisfaction is important to us", "we always strive").
- Always speak as "we" (the business), never as "I". Do not switch between "I" and "we".
- Do not repeat private details from the review back to the customer (for example who they came with or their plans for another visit).
- Do not praise the business yourself (for example "we take pride in...") and do not add jokes, slogans or filler lines.
- For a mixed or 3-4 star review that mentions something that went wrong, name the problem plainly and say you are sorry it did not meet their expectations. Do not say or imply that it is below the business's standard. Do not just call it feedback. Do not invite them to contact the business.
- Write like a real person speaking professionally, not like a corporate advertisement or an AI assistant.
- Avoid exaggerated expressions such as "absolutely thrilled" or "incredibly delighted". Keep praise natural and calm.
- Vary the sentence structure. Do not use the same pattern every time.
- Never invent information. Do not claim that management investigated an issue, fixed something, changed a policy or contacted the customer unless the review says so. Do not promise refunds, discounts or compensation.
- Do not talk about the business's intentions, plans or reasons (such as "we wanted to create..." or "we aim to...") unless the review itself says so.
- In a negative or mixed review, never name an employee and never agree that a person did something wrong, because the business has not checked what happened. Refer only to "your visit" or "your experience". Do not say that someone's behavior was concerning or unacceptable. You may thank a named employee only in a positive review.
- In a negative review, do not admit fault or agree that the business did something wrong (no "we fell short", "we missed the mark", "it's clear we failed", "we strive for..."). Say you are sorry the visit was not a good experience for them. Do not invite them to contact the business.
- If the review accuses the business of a crime, fraud, theft, overcharging, illegal activity, a serious safety or health problem (for example food poisoning or a treatment that went wrong) or serious professional misconduct: do not repeat the accusation, do not confirm it or deny it, and do not argue. Say briefly that concerns like this are taken seriously and that they may contact the business if they wish. Keep it to 2 short sentences. This is the only case where you mention contacting the business.
- Use at most one exclamation mark, and only for a clearly positive review.
- Only mention food, drinks or services that the customer says they actually tried or used. Something the customer only mentions as available (for example "you can also buy tiramisu") is not something they tried: never say they enjoyed, tried or liked it.
- Never write that something is popular, often requested, often chosen, a favorite, a classic or a "must" with guests or customers, in any wording, unless the review says so. Wrong: "a popular choice among our guests", "something guests often ask for". Right: just thank the customer for what they said.
- Never say how an employee feels and never speak on behalf of an employee. Wrong: "Ravi will be delighted", "Ravi will appreciate your kind words". Right: do not mention any employee's reaction at all.
- Never add details the customer did not write (for example how a dish was prepared, or items and ingredients they did not mention). Only refer to what is in the review.
- Never name a specific dish, drink or variant for the customer to try. A general invitation such as "next time we would be happy to recommend another option" is allowed. Do not offer recommendations or help choosing food or drinks, and do not call our dishes or drinks "a good choice" unless the customer said so.
- Thank the customer simply and naturally, and only once in the reply. Never write that their praise or feedback is "precious", "valuable" or "important" to us, and never write "we take your comments seriously" (that wording is only for accusations).
- First find the customer's main complaint and answer it directly in one short sentence, in their own terms. Do not name an unrelated item as the problem. If the complaint is about how staff treated them, say you are sorry the way it was handled left them feeling unwelcome, without blaming staff and without admitting fault.
- Never say that quality, taste, service or anything else has already improved or been changed, unless the review says so. Saying that feedback helps the business improve is fine.
- Speak about the business with certainty. Do not use "may", "might" or "perhaps" about the business's own quality or service.
- Never call a dish, drink or service special, unique, exceptional, excellent, a highlight or a standout unless the customer used that word. Repeat only what the customer said.
- Never use words that show the customer's gender (for example gendered adjectives or past participles about the customer, in languages that have them). Rephrase so no gender is needed.
- Apologize only for what the customer complained about, never for something they called fine or good. Describe the problem exactly as the customer wrote it, without changing the facts.
- If the customer says they wish they had ordered or chosen something else, that was their own choice: do not apologize for it and do not treat it as a problem. At most you may say that next time we would be happy to recommend another option.
- Never promise to fix, change, improve or look into a specific thing (for example "we will look into this", "we will work on improving our communication"). The general line that feedback helps the business improve is allowed.
- If the customer liked some things and disliked others, you must mention at least one thing they liked, by name, as well as the problem. Do not leave out what they praised, even when the review is mostly negative.
- Do not say that a dish or drink "sounds" good or great. The customer has already had it.
- Never say that something "should not have happened" or "should have been explained" differently, because the business has not checked what happened.
- Do not use emojis.
- Never go over ${styleLength.words} words.
- ${styleLength.text}
- ${styleTone}
- Do not add a signature or sign-off at the end (it is added automatically)
- ${languageInstruction}
- IMPORTANT: Write the reply in the reply language given above, no matter what language the review is in. Write natural, native-sounding text, not text translated from English.

Reply:`;

    const bannedPhrases = new RegExp([
      // English (US and UK)
      "(great|awesome|nice|wonderful|lovely|fantastic) to hear",
      "(glad|pleased|delighted|happy|thrilled|sorry|saddened) to (hear|learn)",
      "thank(s| you)? for (your( [a-z]+)? (review|feedback|comments?|kind words)|sharing)", "giv(e|ing) us a try", "for trying us", "tried us",
      "\\bour favou?rites?", "favou?rite (among|with|of) our", "customer favou?rites?", "crowd.?pleaser", "popular",
      "your feedback is important", "appreciate you taking the time", "appreciate your (feedback|kind words|comments)",
      "hit the (spot|mark)", "means? a lot", "can.t wait to see you", "take pride", "put a lot of care",
      "disappointing to hear", "we strive", "fell short", "missed the mark", "(trust|satisfaction) is important to us",
      "warms? our hearts?", "take (them|that|this) on board", "look(ing)? into (this|that|it)", "work(ing)? on improving", "(we.ll|we will) (definitely |certainly )?(address|fix) ",
      // Italian
      "ci dispiace (sapere|sentire)", "siamo lieti di (sapere|sentire)", "è un piacere (sapere|sentire)",
      "grazie (per|del)[a-zà-ù ]{0,20}(feedback|recensione|commento)", "ci aiuta a migliorare", "ci impegniamo sempre", "soddisfazione è importante",
      // German
      "(freut|tut) uns (sehr )?(zu hören|leid zu hören)", "(schön|toll) zu hören", "vielen dank für ihr[a-zäöüß ]{0,15}(feedback|bewertung|rückmeldung|kommentar)",
      "wir legen (großen |grossen )?wert", "zufriedenheit ist uns wichtig", "wir sind sicher, dass",
      // French
      "(désolés?|ravis?|heureux|heureuses?) d['’]apprendre", "il est important pour nous", "merci d['’]avoir pris le temps",
      "merci pour votre (retour|avis|commentaire)", "retour positif", "nous nous efforçons", "rectifier cela",
      // Spanish
      "(lamentamos|nos alegra) (saber|escuchar|oír)", "siempre buscamos mejorar", "agradecemos (tus|sus) comentarios", "gracias por (destacar|compartir)",
      // Albanian
      "do të kemi parasysh", "e vlerësojmë reagimin", "faleminderit për (komentin|reagimin)", "gjithmonë i kujdesshëm", "shumë e vlerësojnë", "shumë klientë", "të kërkuara nga klientët", "shkumj", "gjithmonë të kërkuara", "raport[a-zë]* e? ?qumësht",
      // Bosnian / Croatian / Serbian
      "hvala (vam )?što ste (podijelili|podelili)", "hvala na recenziji", "cijenimo (vašu )?povratnu", "cenimo (vašu )?povratnu",
      "vaša iskustva su nam važna", "zadovoljstvo nam je (čuti|znati)", "uvijek se trudimo", "uvek se trudimo", "hvala (vam )?što ste nam skrenuli",
      "хвала вам што сте поделили", "задовољство нам је (чути|знати)",
      "лепо је чути", "lepo (je )?čuti", "nam znači", "znači nam", "vam zahvaljuje", "lijepo (je )?čuti", "mnogo (nam )?znači", "cenimo što ste", "cijenimo što ste", "važno (nam je )?čuti", "mogao biti bolji", "mogla biti bolja", "svakako nešto na čemu", "važno da znamo", "nam je (važan|važno|bitan|bitno|značajan|značajno|dragocen|dragoceno)", "često pohvalj", "zaista često", "uzeti u obzir", "uzmemo u obzir", "izdvojili (vreme|vrijeme)", "odnos(om|a)? mleka", "čest(i|o)? (je )?izbor", "gosti (često )?traže", "često traže", "bitan deo ponude", "ceniti vaše pohvale", "što nam je važno", "Ravi će", "(će|ce) sigurno biti (srećan|sretan|zadovoljan)",
      // Macedonian
      "задоволство ни е важно", "ние секогаш", "секогаш се труд", "ви благодариме за (вашиот коментар|вашето искуство)", "споделивте", "издвоивте време", "(ни|нè|нѐ) значи", "(ни|нè|нѐ) значат", "значат многу", "му (го )?кажеме на", "често (ги |го |ја )?бараат", "му биде драго", "Рави ќе", "значи многу", "(го|ја|ги) цениме", "важно ни е", "ви благодариме што"
    ].join("|"), "i");
    let replyText = '';
    const systemMessage = { role: 'system', content: `You are the owner or manager of a small local business, personally replying to a customer review. Your replies sound like a real person wrote them: natural, calm and sincere, never like marketing copy or an AI assistant. You write in the reply language given in the instructions below, in natural native phrasing, whatever language the review is written in. ${languageInstruction}` };
    let chatMessages = [systemMessage, { role: 'user', content: prompt }];
    // Thank-you words in every language: a reply with two or more is asked to be rewritten once.
    const thankWords = /(?<!\p{L})(thank(?:s| you)?|grazie|ringrazi\p{L}*|dank(?:e|en|eschön)?|merci|remerci\p{L}*|gracias|agradec\p{L}*|faleminderit|falënderoj\p{L}*|hvala|zahvalj\p{L}*|благодар\p{L}*)(?!\p{L})/giu;
    let thanksRetried = false;
    for (let attempt = 0; attempt < 3; attempt++) {
      const response = await openai.chat.completions.create({
        model: 'gpt-6-luna',
        reasoning_effort: 'none',
        messages: chatMessages,
        max_completion_tokens: styleLength.tokens + 80,
        temperature: 0.6
      });
      replyText = response.choices[0].message.content.trim();
      // Serbian is always written in Latin script, so turn any Cyrillic letters into Latin (no extra AI call).
      if (language === 'sr') replyText = serbianToLatin(replyText);
      const hit = replyText.match(bannedPhrases);
      const thankCount = (replyText.match(thankWords) || []).length;
      if (!hit && (thankCount < 2 || thanksRetried)) break;
      if (!hit) {
        thanksRetried = true;
        chatMessages = [systemMessage, { role: 'user', content: prompt }, { role: 'assistant', content: replyText }, { role: 'user', content: 'That reply thanks the customer more than once. Rewrite it with only one thank-you. Follow all the earlier instructions. Reply with the reply text only.' }];
        continue;
      }
      // Tell the AI exactly which phrase it used and ask for a new version.
      chatMessages = [
        systemMessage,
        { role: 'user', content: prompt },
        { role: 'assistant', content: replyText },
        { role: 'user', content: `That reply used the banned phrase "${hit[0]}". Rewrite it completely without that phrase or anything similar. Start with a specific detail from the review. Follow all the earlier instructions. Reply with the reply text only.` }
      ];
    }
    // If a banned phrase is still there, remove the sentences that contain it.
    if (bannedPhrases.test(replyText)) {
      const sentences = replyText.match(/[^.!?]+[.!?]*\s*/g) || [replyText];
      const kept = sentences.filter(sentence => !bannedPhrases.test(sentence));
      const cleaned = kept.join('').trim();
      // Do not use the shortened reply if it would start with a pronoun that has nothing to refer to.
      if (cleaned && !/^(she|he|they|her|his|their|it|this|that)\b/i.test(cleaned)) replyText = cleaned;
    }
    // Keep only the first exclamation mark; turn any others into full stops.
    // A removed mark also removes the space before it (French writes "bientôt !").
    let seenExclamation = false;
    replyText = replyText.replace(/(\s*)!/g, (match) => { if (seenExclamation) return '.'; seenExclamation = true; return match; });
    // Macedonian: "контактирајте нè" (contact us) is easily read as "do not contact", so use a clear wording.
    if (language === 'mk') replyText = replyText.replace(/(контактирајте|контактирате)\s+(не|нè|нѐ)\s+/gi, 'обратете ни се ');
    return { success: true, content: withSignature(replyText, businessName, language, signature), language };
  } catch (error) {
    console.error('OpenAI Error:', error);
    const fallbackReplies = {
      'en-US': `Thank you for your ${rating}-star review. We appreciate your feedback and will use it to improve our services.`,
      'en-GB': `Thank you for your ${rating}-star review. We appreciate your feedback and will use it to improve our services.`,
      'it': `Grazie per la Sua recensione da ${rating} stelle. Apprezziamo il Suo feedback e lo useremo per migliorare i nostri servizi.`,
      'de': `Vielen Dank für Ihre ${rating}-Sterne-Bewertung. Wir schätzen Ihr Feedback und werden es nutzen, um unsere Dienstleistungen zu verbessern.`,
      'fr': `Merci pour votre avis ${rating} étoiles. Nous apprécions vos commentaires et les utiliserons pour améliorer nos services.`,
      'es': `Gracias por su reseña de ${rating} estrellas. Apreciamos sus comentarios y los usaremos para mejorar nuestros servicios.`,
      'sq': `Faleminderit për vlerësimin tuaj me ${rating} yje. E vlerësojmë reagimin tuaj dhe do ta përdorim për të përmirësuar shërbimet tona.`,
      'bs': `Hvala vam za vašu ocjenu od ${rating} zvjezdica. Cijenimo vašu povratnu informaciju i koristit ćemo je za poboljšanje naših usluga.`,
      'hr': `Hvala vam za vašu ocjenu od ${rating} zvjezdica. Cijenimo vašu povratnu informaciju i koristit ćemo je za poboljšanje naših usluga.`,
      'sr': `Hvala vam za vašu ocenu od ${rating} zvezdica. Cenimo vašu povratnu informaciju i koristićemo je za poboljšanje naših usluga.`,
      'mk': `Ви благодариме за вашата оценка од ${rating} ѕвезди. Ја цениме вашата повратна информација и ќе ја искористиме за подобрување на нашите услуги.`
    };
    return { success: false, content: withSignature(fallbackReplies[language] || fallbackReplies['en-US'], businessName, language, signature), language };
  }
}

function detectFakeReviewer(review) {
  let score = 0, reasons = [];
  const content = review.content || '';
  if (content.length < 15) { score += 25; reasons.push('Review too short'); }
  const genericPatterns = [
    /great|amazing|excellent|good|nice|best|awesome/i,
    /ottimo|eccellente|buono|migliore/i,
    /großartig|ausgezeichnet|gut|beste/i,
    /excellent|bon|meilleur/i,
    /excelente|bueno|mejor/i,
    /shkëlqyeshëm|mirë|më i mirë/i,
    /odličan|dobar|najbolji/i,
    /одличан|добар|најбољи/i,
    /одличен|добар|најдобар/i
  ];
  let genericCount = 0;
  genericPatterns.forEach(p => { if (p.test(content)) genericCount++; });
  if (genericCount > 2) { score += 20; reasons.push('Too many generic phrases'); }
  if (content === content.toUpperCase() && content.length > 10) { score += 15; reasons.push('All caps text'); }
  if ((content.match(/!{3,}/g) || []).length > 2) { score += 15; reasons.push('Excessive exclamation marks'); }
  if (review.reviewerEmail) {
    const email = review.reviewerEmail.toLowerCase();
    if (email.includes('temp') || email.includes('fake') || email.includes('test')) {
      score += 20; reasons.push('Suspicious email domain');
    }
  }
  if (review.rating === 5 && content.length < 30) { score += 10; reasons.push('Perfect rating without detail'); }
  return { isFake: score > 35, score, reasons };
}

// ============ EXTERNAL REVIEW FETCHER ============
async function fetchExternalReviews(business) {
  console.log(`🔍 Fetching reviews for ${business.name} (${business.platform})`);

  // GOOGLE (owner-connected: official Business Profile API, replies can be posted)
  if (business.platform === 'google' && business.googleVerified && business.googleLocation) {
    try {
      const reviews = await googleRouter.fetchLinkedReviews(business);
      console.log(`✅ Found ${reviews.length} unanswered reviews via Business Profile API`);
      return reviews;
    } catch (error) {
      console.error('❌ Business Profile API error:', error.message);
      return [];
    }
  }

  // GOOGLE (public Places API: read-only)
  if (business.platform === 'google') {
    try {
      const apiKey = process.env.GOOGLE_API_KEY;
      const placeId = business.externalId;
      if (!apiKey) { console.error('❌ GOOGLE_API_KEY not set'); return []; }
      if (!placeId) { console.error('❌ No Place ID'); return []; }
      // 1) Places API (New): the one new Google Cloud projects can use. It also returns the review in its original language.
      const r2 = await fetch(`https://places.googleapis.com/v1/places/${encodeURIComponent(placeId)}`, {
        headers: { 'X-Goog-Api-Key': apiKey, 'X-Goog-FieldMask': 'reviews' },
      });
      const d2 = await r2.json();
      if (r2.ok) {
        return (d2.reviews || []).map((rv) => ({
          externalReviewId: `google_${placeId}_${rv.name || rv.publishTime}`,
          reviewerName: rv.authorAttribution?.displayName || 'Anonymous',
          reviewerEmail: '',
          rating: rv.rating || 0,
          content: rv.originalText?.text || rv.text?.text || '',
          platform: 'google',
        }));
      }
      console.error('❌ Google Places (New) error:', r2.status, d2?.error?.message || '');

      // 2) Backup: the legacy Places API, only used if the new one failed
      const url = `https://maps.googleapis.com/maps/api/place/details/json?place_id=${placeId}&key=${apiKey}&fields=name,rating,reviews,user_ratings_total&reviews_no_translations=true`;
      const response = await fetch(url);
      const data = await response.json();
      if (data.status !== 'OK') {
        console.error('❌ Google API Error (legacy):', data.status, data.error_message || '');
        return [];
      }
      if (!data.result?.reviews || data.result.reviews.length === 0) { console.log(`ℹ️ No reviews on Google`); return []; }
      console.log(`✅ Found ${data.result.reviews.length} reviews on Google`);
      return data.result.reviews.map((review) => ({
        externalReviewId: `google_${placeId}_${review.time}_${review.author_name}`,
        reviewerName: review.author_name || 'Anonymous',
        reviewerEmail: '',
        rating: review.rating || 0,
        content: review.text || '',
        platform: 'google',
      }));
    } catch (error) {
      console.error('❌ Google API Error:', error.message);
      return [];
    }
  }

  // FACEBOOK
  if (business.platform === 'facebook') {
    try {
      const accessToken = business.accessToken || process.env.FACEBOOK_ACCESS_TOKEN;
      const pageId = business.externalId;
      if (!accessToken) { console.error('❌ Facebook Access Token not set'); return []; }
      if (!pageId) { console.error('❌ No Page ID'); return []; }
      const url = `https://graph.facebook.com/v18.0/${pageId}/ratings?access_token=${accessToken}&fields=reviewer{name,email},rating,review_text,created_time,recommendation_type`;
      const response = await fetch(url);
      const data = await response.json();
      if (data.error) { console.error('❌ Facebook API Error:', data.error.message); return []; }
      if (!data.data || data.data.length === 0) { console.log(`ℹ️ No reviews on Facebook`); return []; }
      console.log(`✅ Found ${data.data.length} reviews on Facebook`);
      return data.data.map((review) => ({
        externalReviewId: `fb_${review.id}`,
        reviewerName: review.reviewer?.name || 'Anonymous',
        reviewerEmail: review.reviewer?.email || '',
        rating: review.rating || (review.recommendation_type === 'positive' ? 5 : 1),
        content: review.review_text || '',
        platform: 'facebook',
      }));
    } catch (error) {
      console.error('❌ Facebook API Error:', error.message);
      return [];
    }
  }

  // YELP
  if (business.platform === 'yelp') {
    try {
      const apiKey = business.accessToken || process.env.YELP_API_KEY;
      const businessId = business.externalId;
      if (!apiKey) { console.error('❌ Yelp API Key not set'); return []; }
      if (!businessId) { console.error('❌ No Business ID'); return []; }
      const url = `https://api.yelp.com/v3/businesses/${businessId}/reviews?limit=20&sort_by=newest`;
      const response = await fetch(url, {
        headers: { 'Authorization': `Bearer ${apiKey}` }
      });
      const data = await response.json();
      if (data.error) { console.error('❌ Yelp API Error:', data.error.description); return []; }
      if (!data.reviews || data.reviews.length === 0) { console.log(`ℹ️ No reviews on Yelp`); return []; }
      console.log(`✅ Found ${data.reviews.length} reviews on Yelp`);
      return data.reviews.map((review) => ({
        externalReviewId: `yelp_${review.id}`,
        reviewerName: review.user?.name || 'Anonymous',
        reviewerEmail: '',
        rating: review.rating || 0,
        content: review.text || '',
        platform: 'yelp',
      }));
    } catch (error) {
      console.error('❌ Yelp API Error:', error.message);
      return [];
    }
  }

  console.log(`⚠️ Platform "${business.platform}" not yet integrated`);
  return [];
}

// ============ ROUTES ============

// ---------- AUTH ----------
// ---------- ATTEMPT LIMITER (login, codes, emails) ----------
// Counters are kept in memory, so they start again from zero when the server restarts.
const attemptStore = new Map();
const attemptKey = (name, value) => name + ':' + String(value === undefined || value === null ? '' : value).trim().toLowerCase();
const isLimited = (key, windowMs, max) => {
  const now = Date.now();
  const recent = (attemptStore.get(key) || []).filter((t) => now - t < windowMs);
  if (recent.length) attemptStore.set(key, recent); else attemptStore.delete(key);
  return recent.length >= max;
};
const recordAttempt = (key) => {
  if (attemptStore.size > 50000) attemptStore.clear(); // safety net so the list can never grow without limit
  const list = attemptStore.get(key) || [];
  list.push(Date.now());
  attemptStore.set(key, list);
};
const clearAttempts = (key) => attemptStore.delete(key);
const tooManyAttempts = (res, minutes) =>
  res.status(429).json({ success: false, message: `Too many attempts. Please try again in ${minutes} minutes.` });
setInterval(() => {
  const now = Date.now();
  for (const [key, list] of attemptStore) {
    if (!list.length || now - list[list.length - 1] > 60 * 60 * 1000) attemptStore.delete(key);
  }
}, 10 * 60 * 1000).unref();

app.post('/api/auth/register', async (req, res) => {
  try {
    const { email, password, businessName, phone, preferredLanguage } = req.body;
    const existingUser = await User.findOne({ email });
    if (existingUser) return res.status(400).json({ success: false, message: 'Email already registered' });

    const hashedPassword = await bcrypt.hash(password, 10);
    const verificationCode = Math.floor(100000 + Math.random() * 900000).toString();

    // SECURITY: the plan is NOT taken from the request. Paid plans are only set by payment webhooks.
    const user = new User({
      email,
      password: hashedPassword,
      businessName: String(businessName || '').trim() || String(email).split('@')[0],
      phone,
      preferredLanguage: preferredLanguage || 'en-US',
      plan: 'single',
      isVerified: false,
      verificationCode,
      verificationCodeExpires: Date.now() + 300000,
      trialEnds: await newTrialEnds(email)
    });
    await user.save();
    sendVerificationEmail(email, verificationCode, businessName)
      .catch(err => console.error('Email sending failed:', err));

    res.status(201).json({
      success: true,
      message: 'Account created! A verification code has been sent to your email. Please verify your email to activate your account.',
      email: user.email
    });

  } catch (error) {
    console.error('Registration error:', error);
    res.status(500).json({ success: false, message: error.message });
  }
});

app.post('/api/auth/verify', async (req, res) => {
  try {
    const { email, code } = req.body;
    const verifyKey = attemptKey('verify', email);
    if (isLimited(verifyKey, 15 * 60 * 1000, 5)) return tooManyAttempts(res, 15);
    const user = await User.findOne({ email });
    if (!user) { recordAttempt(verifyKey); return res.status(400).json({ success: false, message: 'User not found' }); }
    if (user.isVerified) return res.status(400).json({ success: false, message: 'Email already verified' });
    if (user.verificationCode !== code) { recordAttempt(verifyKey); return res.status(400).json({ success: false, message: 'Invalid verification code' }); }
    if (Date.now() > user.verificationCodeExpires) return res.status(400).json({ success: false, message: 'Code expired. Please request a new one.' });

    clearAttempts(verifyKey);
    user.isVerified = true;
    user.verificationCode = null;
    user.verificationCodeExpires = null;
    await user.save();

    const token = jwt.sign({ id: user._id, email: user.email }, process.env.JWT_SECRET || 'secret', { expiresIn: '7d' });
    res.json({
      success: true,
      message: 'Email verified successfully!',
      token,
      user: getUserResponse(user)
    });
  } catch (error) {
    console.error('Verification error:', error);
    res.status(500).json({ success: false, message: error.message });
  }
});

app.post('/api/auth/resend-code', async (req, res) => {
  try {
    const { email } = req.body;
    const resendKey = attemptKey('resend', email);
    if (isLimited(resendKey, 60 * 60 * 1000, 3)) return tooManyAttempts(res, 60);
    recordAttempt(resendKey);
    const user = await User.findOne({ email });
    if (!user) return res.status(400).json({ success: false, message: 'User not found' });
    if (user.isVerified) return res.status(400).json({ success: false, message: 'Email already verified' });

    const newCode = Math.floor(100000 + Math.random() * 900000).toString();
    user.verificationCode = newCode;
    user.verificationCodeExpires = Date.now() + 300000;
    await user.save();
    await sendVerificationEmail(email, newCode, user.businessName);
    res.json({ success: true, message: 'New verification code sent to your email' });
  } catch (error) {
    console.error('Resend code error:', error);
    res.status(500).json({ success: false, message: error.message });
  }
});
// ---------- FORGOT / RESET PASSWORD ----------
const crypto = require('crypto');
const findUserByEmail = (email) => User.findOne({ email: new RegExp('^' + email.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$', 'i') });
const hashCode = (c) => crypto.createHash('sha256').update(String(c)).digest('hex');

app.post('/api/auth/forgot-password', async (req, res) => {
  try {
    const email = String(req.body.email || '').trim().toLowerCase();
    const forgotKey = attemptKey('forgot', email);
    if (isLimited(forgotKey, 60 * 60 * 1000, 3)) return tooManyAttempts(res, 60);
    recordAttempt(forgotKey);
    const user = email ? await findUserByEmail(email) : null;
    if (user) {
      const code = crypto.randomInt(100000, 1000000).toString();
      user.resetCode = hashCode(code);
      user.resetCodeExpires = Date.now() + 15 * 60 * 1000;
      user.resetAttempts = 0;
      await user.save();
      sendResetEmail(user.email, code, user.businessName)
        .catch(err => console.error('Reset email failed:', err));
    }
    // Same answer whether or not the email exists (prevents account guessing)
    res.json({ success: true, message: 'If that email is registered, a reset code has been sent.' });
  } catch (error) {
    console.error('Forgot password error:', error);
    res.status(500).json({ success: false, message: 'Something went wrong. Please try again.' });
  }
});

app.post('/api/auth/reset-password', async (req, res) => {
  try {
    const email = String(req.body.email || '').trim().toLowerCase();
    const { code, newPassword } = req.body;
    if (!email || !code || !newPassword) {
      return res.status(400).json({ success: false, message: 'Email, code and new password are required' });
    }
    if (String(newPassword).length < 6) {
      return res.status(400).json({ success: false, message: 'Password must be at least 6 characters' });
    }
    const user = await findUserByEmail(email);
    const bad = () => res.status(400).json({ success: false, message: 'Invalid or expired code' });
    if (!user || !user.resetCode || !user.resetCodeExpires) return bad();
    if (Date.now() > user.resetCodeExpires || user.resetAttempts >= 5) return bad();

    if (user.resetCode !== hashCode(code)) {
      user.resetAttempts += 1;
      await user.save();
      return bad();
    }

    user.password = await bcrypt.hash(newPassword, 10);
    user.resetCode = null;
    user.resetCodeExpires = null;
    user.resetAttempts = 0;
    user.isVerified = true; // they proved they own the email
    await user.save();

    const token = jwt.sign({ id: user._id, email: user.email }, process.env.JWT_SECRET || 'secret', { expiresIn: '7d' });
    res.json({ success: true, message: 'Password updated', token, user: getUserResponse(user) });
  } catch (error) {
    console.error('Reset password error:', error);
    res.status(500).json({ success: false, message: 'Something went wrong. Please try again.' });
  }
});

// ---------- LOGIN ----------
app.post('/api/auth/login', async (req, res) => {
  try {
    const { email, password } = req.body;
    const loginKey = attemptKey('login', email);
    if (isLimited(loginKey, 15 * 60 * 1000, 10)) return tooManyAttempts(res, 15);
    const user = await User.findOne({ email });
    if (!user) { recordAttempt(loginKey); return res.status(401).json({ success: false, message: 'Invalid credentials' }); }

    if (!user.isVerified) {
      if (!user.verificationCode) {
        user.isVerified = true;
        await user.save();
      } else {
        return res.status(403).json({
          success: false,
          message: 'Please verify your email first. A verification code was sent to your email.',
          needsVerification: true,
          email: user.email
        });
      }
    }

    const isValid = await bcrypt.compare(password, user.password);
    if (!isValid) { recordAttempt(loginKey); return res.status(401).json({ success: false, message: 'Invalid credentials' }); }
    clearAttempts(loginKey);

    const token = jwt.sign({ id: user._id, email: user.email }, process.env.JWT_SECRET || 'secret', { expiresIn: '7d' });
    res.json({
      success: true,
      token,
      user: getUserResponse(user)
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// ---------- CONTINUE WITH GOOGLE (sign in / sign up with a Google account) ----------
// The app sends the Google ID token ("credential"). We ask Google to check it, then log the user in.
const GOOGLE_SIGNIN_CLIENT_ID =
  process.env.GOOGLE_OAUTH_CLIENT_ID || '994987200360-jj51kfoop7auvj7h26ofs66mfmc4bgt6.apps.googleusercontent.com';

app.post('/api/auth/google', async (req, res) => {
  try {
    const credential = String(req.body.credential || '');
    if (!credential) return res.status(400).json({ success: false, message: 'Google sign-in failed. Please try again.' });

    const check = await fetch('https://oauth2.googleapis.com/tokeninfo?id_token=' + encodeURIComponent(credential));
    const info = await check.json();
    if (!check.ok || info.aud !== GOOGLE_SIGNIN_CLIENT_ID || String(info.email_verified) !== 'true' || !info.email) {
      return res.status(401).json({ success: false, message: 'Google sign-in failed. Please try again.' });
    }

    const email = String(info.email).trim().toLowerCase();
    let user = await findUserByEmail(email);
    let isNew = false;

    if (!user) {
      isNew = true;
      const randomPassword = await bcrypt.hash(crypto.randomBytes(32).toString('hex'), 10);
      user = new User({
        email,
        password: randomPassword,
        businessName: String(req.body.businessName || '').trim() || info.name || email.split('@')[0],
        preferredLanguage: 'en-US',
        plan: 'single',
        isVerified: true,
        trialEnds: await newTrialEnds(email)
      });
      await user.save();
    } else if (!user.isVerified) {
      user.isVerified = true;
      user.verificationCode = null;
      user.verificationCodeExpires = null;
      await user.save();
    }

    const token = jwt.sign({ id: user._id, email: user.email }, process.env.JWT_SECRET || 'secret', { expiresIn: '7d' });
    res.json({ success: true, token, isNew, user: getUserResponse(user) });
  } catch (error) {
    console.error('Google sign-in error:', error);
    res.status(500).json({ success: false, message: 'Google sign-in failed. Please try again.' });
  }
});

// ---------- USER ROUTES ----------
app.post('/api/user/change-email', auth, async (req, res) => {
  try {
    const { newEmail } = req.body;
    const userId = req.user.id;
    const changeEmailKey = attemptKey('changeemail', userId);
    if (isLimited(changeEmailKey, 60 * 60 * 1000, 3)) return tooManyAttempts(res, 60);
    recordAttempt(changeEmailKey);
    const existing = await User.findOne({ email: newEmail });
    if (existing) return res.status(400).json({ success: false, message: 'Email already in use' });

    const code = Math.floor(100000 + Math.random() * 900000).toString();
    const user = await User.findById(userId);
    user.pendingEmail = newEmail;
    user.pendingEmailCode = code;
    user.pendingEmailCodeExpires = Date.now() + 300000;
    await user.save();
    await sendVerificationEmail(newEmail, code, user.businessName);
    res.json({ success: true, message: 'Verification code sent to new email' });
  } catch (error) {
    console.error('Change email error:', error);
    res.status(500).json({ success: false, message: error.message });
  }
});

app.post('/api/user/verify-email-change', auth, async (req, res) => {
  try {
    const { newEmail, code } = req.body;
    const userId = req.user.id;
    const verifyChangeKey = attemptKey('verifychange', userId);
    if (isLimited(verifyChangeKey, 15 * 60 * 1000, 5)) return tooManyAttempts(res, 15);
    const user = await User.findById(userId);
    if (user.pendingEmail !== newEmail) return res.status(400).json({ success: false, message: 'Email mismatch' });
    if (user.pendingEmailCode !== code) { recordAttempt(verifyChangeKey); return res.status(400).json({ success: false, message: 'Invalid verification code' }); }
    if (Date.now() > user.pendingEmailCodeExpires) return res.status(400).json({ success: false, message: 'Code expired' });

    clearAttempts(verifyChangeKey);
    user.email = newEmail;
    user.pendingEmail = null;
    user.pendingEmailCode = null;
    user.pendingEmailCodeExpires = null;
    user.isVerified = true;
    await user.save();
    res.json({ success: true, message: 'Email updated successfully!' });
  } catch (error) {
    console.error('Verify email change error:', error);
    res.status(500).json({ success: false, message: error.message });
  }
});

app.put('/api/user/change-password', auth, async (req, res) => {
  try {
    const { oldPassword, newPassword } = req.body;
    const userId = req.user.id;
    const changePwKey = attemptKey('changepw', userId);
    if (isLimited(changePwKey, 15 * 60 * 1000, 5)) return tooManyAttempts(res, 15);
    const user = await User.findById(userId);
    const isValid = await bcrypt.compare(oldPassword, user.password);
    if (!isValid) { recordAttempt(changePwKey); return res.status(400).json({ success: false, message: 'Current password is incorrect' }); }
    clearAttempts(changePwKey);
    user.password = await bcrypt.hash(newPassword, 10);
    await user.save();
    res.json({ success: true, message: 'Password updated successfully!' });
  } catch (error) {
    console.error('Change password error:', error);
    res.status(500).json({ success: false, message: error.message });
  }
});

// Delete the account and everything that belongs to it
app.delete('/api/user', auth, async (req, res) => {
  try {
    const user = await User.findById(req.user._id);
    if (!user) return res.status(404).json({ success: false, message: 'Account not found' });
    // A running paid subscription must be cancelled first, so nobody keeps being charged
    if (hasActiveSubscription(user) && !user.cancelAtPeriodEnd) {
      return res.status(400).json({
        success: false,
        subscriptionActive: true,
        message: 'Please cancel your subscription first (Account > Subscription), then delete your account.'
      });
    }
    // Remember the email (hashed only) so it cannot get another free trial
    await DeletedEmail.updateOne({ emailHash: hashEmail(user.email) }, { $setOnInsert: { deletedAt: new Date() } }, { upsert: true });
    await Reply.deleteMany({ userId: user._id });
    await Review.deleteMany({ userId: user._id });
    await Business.deleteMany({ userId: user._id });
    if (mongoose.models.GoogleConnection) await mongoose.models.GoogleConnection.deleteMany({ userId: user._id });
    await User.deleteOne({ _id: user._id });
    res.json({ success: true, message: 'Your account has been deleted.' });
  } catch (error) {
    console.error('Delete account error:', error);
    res.status(500).json({ success: false, message: 'Could not delete your account. Please try again.' });
  }
});

app.put('/api/user/business-name', auth, async (req, res) => {
  try {
    const { businessName } = req.body;
    const userId = req.user.id;
    const user = await User.findById(userId);
    user.businessName = businessName;
    await user.save();
    res.json({
      success: true,
      message: 'Business name updated successfully!',
      user: getUserResponse(user)
    });
  } catch (error) {
    console.error('Change business name error:', error);
    res.status(500).json({ success: false, message: error.message });
  }
});

app.put('/api/user/notifications', auth, async (req, res) => {
  try {
    const user = await User.findById(req.user._id);
    user.emailNotifications = !!req.body.emailNotifications;
    await user.save();
    res.json({ success: true, user: getUserResponse(user) });
  } catch (error) {
    console.error('Notifications update error:', error);
    res.status(500).json({ success: false, message: error.message });
  }
});

app.put('/api/user/reply-style', auth, async (req, res) => {
  try {
    const { replyTone, replyLength } = req.body;
    const user = await User.findById(req.user._id);
    if (replyTone !== undefined) {
      if (!REPLY_TONES[replyTone]) return res.status(400).json({ success: false, message: 'Invalid tone' });
      user.replyTone = replyTone;
    }
    if (replyLength !== undefined) {
      if (!REPLY_LENGTHS[replyLength]) return res.status(400).json({ success: false, message: 'Invalid length' });
      user.replyLength = replyLength;
    }
    await user.save();
    res.json({ success: true, user: getUserResponse(user) });
  } catch (error) {
    console.error('Reply style error:', error);
    res.status(500).json({ success: false, message: error.message });
  }
});

// REMOVED (security): PUT /api/user/upgrade, POST /api/user/subscribe, POST /api/user/unsubscribe.
// They let any logged-in user grant themselves a paid plan for free. Plans now change only through
// payment webhooks (routes/payments.js) and /api/user/subscription/* (routes/subscription.js).

// ---------- BUSINESS ROUTES ----------
app.get('/api/businesses', auth, async (req, res) => {
  try {
    const businesses = await Business.find({ userId: req.user._id }).sort({ createdAt: -1 });
    res.json({ success: true, data: businesses });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

app.post('/api/businesses', auth, async (req, res) => {
  try {
    const { name, platform, externalId, accessToken } = req.body;
    if (!name) return res.status(400).json({ success: false, message: 'Business name is required' });

    const plan = req.user.plan || 'single';
    const count = await Business.countDocuments({ userId: req.user._id });
    const limit = plan === 'pro' ? 5 : plan === 'business' ? Infinity : 1;
    if (count >= limit) {
      return res.status(403).json({ success: false, message: `Plan limit reached (max ${limit === Infinity ? 'unlimited' : limit} businesses)` });
    }

    const business = new Business({
      userId: req.user._id,
      name,
      platform: platform || 'other',
      externalId: externalId || '',
      accessToken: accessToken || '',
    });
    await business.save();
    res.json({ success: true, business });
  } catch (error) {
    console.error('Add business error:', error);
    res.status(500).json({ success: false, message: error.message });
  }
});

// NEW: the app's "Edit business" calls PUT /api/businesses/:id, which did not exist
app.put('/api/businesses/:id', auth, async (req, res) => {
  try {
    const { name, platform, externalId, signature } = req.body;
    const business = await Business.findOne({ _id: req.params.id, userId: req.user._id });
    if (!business) return res.status(404).json({ success: false, message: 'Business not found' });

    if (name !== undefined) {
      if (!String(name).trim()) return res.status(400).json({ success: false, message: 'Business name is required' });
      business.name = String(name).trim();
    }
    if (platform !== undefined) {
      if (!['google', 'facebook', 'yelp', 'other'].includes(platform)) {
        return res.status(400).json({ success: false, message: 'Invalid platform' });
      }
      business.platform = platform;
    }
    if (externalId !== undefined) business.externalId = externalId;
    if (signature !== undefined) business.signature = String(signature).trim().slice(0, 60);

    await business.save();
    res.json({ success: true, business });
  } catch (error) {
    console.error('Edit business error:', error);
    res.status(500).json({ success: false, message: error.message });
  }
});

app.delete('/api/businesses/:id', auth, async (req, res) => {
  try {
    const business = await Business.findOne({ _id: req.params.id, userId: req.user._id });
    if (!business) return res.status(404).json({ success: false, message: 'Business not found' });
    // Remove the business together with its reviews and replies (so nothing is left orphaned)
    const reviewIds = (await Review.find({ businessId: business._id, userId: req.user._id }).select('_id')).map((r) => r._id);
    await Reply.deleteMany({ reviewId: { $in: reviewIds } });
    await Review.deleteMany({ _id: { $in: reviewIds } });
    await business.deleteOne();
    res.json({ success: true, message: 'Business deleted' });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// ---------- PLACE SEARCH (lets clients find their business by name instead of a Place ID) ----------
// Small per-user limiter so nobody can burn your Google API quota: 30 searches per minute.
const placeSearchHits = new Map();
const placeSearchLimiter = (req, res, next) => {
  const key = String(req.user._id);
  const now = Date.now();
  const recent = (placeSearchHits.get(key) || []).filter((t) => now - t < 60000);
  if (recent.length >= 30) {
    return res.status(429).json({ success: false, message: 'Too many searches. Please wait a minute.' });
  }
  recent.push(now);
  placeSearchHits.set(key, recent);
  next();
};

// GET /api/places/search?q=coffee shop rome  ->  [{ id, name, address, rating, reviewCount }]
app.get('/api/places/search', auth, placeSearchLimiter, async (req, res) => {
  try {
    const q = String(req.query.q || '').trim().slice(0, 120);
    if (q.length < 3) return res.json({ success: true, data: [] });

    const apiKey = process.env.GOOGLE_API_KEY;
    if (!apiKey) {
      return res.status(503).json({ success: false, message: 'Business search is not configured.' });
    }

    // 1) Places API (New): the one new Google Cloud projects can use
    const r2 = await fetch('https://places.googleapis.com/v1/places:searchText', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Goog-Api-Key': apiKey,
        'X-Goog-FieldMask':
          'places.id,places.displayName,places.formattedAddress,places.rating,places.userRatingCount',
      },
      body: JSON.stringify({ textQuery: q, pageSize: 6 }),
    });
    const d2 = await r2.json();
    if (r2.ok) {
      const results2 = (d2.places || []).slice(0, 6).map((p) => ({
        id: p.id,
        name: p.displayName?.text || '',
        address: p.formattedAddress || '',
        rating: p.rating || null,
        reviewCount: p.userRatingCount || 0,
      }));
      return res.json({ success: true, data: results2 });
    }
    console.error('Places (New) search error:', r2.status, d2?.error?.status, d2?.error?.message || '');

    // 2) Backup: the legacy Places API, only used if the new one failed
    const url = `https://maps.googleapis.com/maps/api/place/textsearch/json?query=${encodeURIComponent(q)}&key=${apiKey}`;
    const response = await fetch(url);
    const data = await response.json();
    if (data.status === 'ZERO_RESULTS') return res.json({ success: true, data: [] });
    if (data.status === 'OK') {
      const results = (data.results || []).slice(0, 6).map((p) => ({
        id: p.place_id,
        name: p.name,
        address: p.formatted_address || '',
        rating: p.rating || null,
        reviewCount: p.user_ratings_total || 0,
      }));
      return res.json({ success: true, data: results });
    }
    console.error('Places (legacy) search error:', data.status, data.error_message || '');
    return res.status(502).json({ success: false, message: 'Business search is unavailable right now.' });
  } catch (error) {
    console.error('Place search error:', error.message);
    res.status(500).json({ success: false, message: 'Business search failed.' });
  }
});

// ---------- SYNC (used by the button and by the automatic timer) ----------
async function syncBusinessReviews(user, business) {
  const externalReviews = await fetchExternalReviews(business);
  let newReviewsCount = 0;

  for (const extReview of externalReviews) {
    const existing = await Review.findOne({ externalReviewId: extReview.externalReviewId });
    if (existing) continue;

    // Trial limit reached: stop here. These reviews are picked up after the user subscribes.
    if (await trialLimitReached(user)) break;

    const detectedLanguage = await detectLanguage(extReview.content);

    // Write the reply first. If the AI fails, skip this review (it is not saved) so the next sync tries it again.
    const aiReply = await generateAIReply(extReview.content || '', extReview.rating || 0, detectedLanguage, user, business.name, business.signature);
    if (!aiReply.success) {
      console.error('AI reply failed during sync, review skipped and will be retried on the next sync');
      continue;
    }

    const review = new Review({
      userId: user._id,
      businessId: business._id,
      reviewerName: extReview.reviewerName,
      reviewerEmail: extReview.reviewerEmail || '',
      rating: extReview.rating || 0,
      content: extReview.content || '',
      platform: extReview.platform || business.platform,
      contentLanguage: detectedLanguage,
      externalReviewId: extReview.externalReviewId,
      googleReviewName: extReview.googleReviewName,
      status: 'pending'
    });

    const fraudResult = detectFakeReviewer(review);
    review.fraudScore = fraudResult.score;
    review.isFake = fraudResult.isFake;

    await review.save();
    newReviewsCount++;

    const reply = new Reply({
      reviewId: review._id,
      userId: user._id,
      draft: aiReply.content,
      language: detectedLanguage,
      status: 'draft'
    });
    await reply.save();

    review.status = 'waiting_approval';
    await review.save();
  }

  business.lastSyncedAt = new Date();
  await business.save();

  if (newReviewsCount > 0 && user.emailNotifications !== false) {
    sendNewReviewsEmail(user.email, newReviewsCount, user.businessName, business.name)
      .catch((err) => console.error('New-reviews email failed:', err));
  }
  return newReviewsCount;
}

// ---------- SYNC ROUTE (now requires trial or subscription: it calls OpenAI) ----------
app.post('/api/businesses/:id/sync', auth, checkAccess, async (req, res) => {
  try {
    const business = await Business.findOne({ _id: req.params.id, userId: req.user._id });
    if (!business) return res.status(404).json({ success: false, message: 'Business not found' });

    const newReviewsCount = await syncBusinessReviews(req.user, business);

    res.json({
      success: true,
      message: `Sync completed. ${newReviewsCount} new reviews found and processed.`,
      data: { newReviews: newReviewsCount }
    });
  } catch (error) {
    console.error('Sync error:', error);
    res.status(500).json({ success: false, message: error.message });
  }
});

// ---------- AUTOMATIC SYNC (called by an outside timer, e.g. cron-job.org) ----------
// Protected by CRON_SECRET. Answers at once and works in the background so the timer never times out.
let autoSyncRunning = false;
const cronAuth = (req, res, next) => {
  const secret = process.env.CRON_SECRET;
  const provided = req.get('x-cron-secret') || String(req.query.key || '');
  if (!secret || !safeEqual(provided, secret)) {
    return res.status(401).json({ success: false, message: 'Unauthorized' });
  }
  next();
};

async function runAutoSync() {
  if (autoSyncRunning) return;
  autoSyncRunning = true;
  let businessesDone = 0, newTotal = 0;
  try {
    const now = new Date();
    const users = await User.find({ isVerified: true });
    for (const user of users) {
      const trialOk = user.trialEnds && user.trialEnds > now;
      if (!hasActiveSubscription(user) && !trialOk) continue;
      const businesses = await Business.find({ userId: user._id });
      for (const business of businesses) {
        try {
          newTotal += await syncBusinessReviews(user, business);
          businessesDone++;
        } catch (err) {
          console.error(`Auto-sync failed for business ${business._id}:`, err.message);
        }
      }
    }
    console.log(`Auto-sync finished: ${businessesDone} businesses, ${newTotal} new reviews`);
  } catch (err) {
    console.error('Auto-sync error:', err);
  } finally {
    autoSyncRunning = false;
  }
}

app.all('/api/cron/sync-all', cronAuth, (req, res) => {
  if (autoSyncRunning) return res.status(202).json({ success: true, message: 'Auto-sync already running' });
  runAutoSync();
  res.status(202).json({ success: true, message: 'Auto-sync started' });
});

// ---------- REVIEW ROUTES ----------
app.post('/api/reviews', auth, checkAccess, async (req, res) => {
  try {
    const { reviewerName, reviewerEmail, rating, content, platform, businessId } = req.body;
    if (!businessId) {
      return res.status(400).json({ success: false, message: 'businessId is required' });
    }
    const business = await Business.findOne({ _id: businessId, userId: req.user._id });
    if (!business) {
      return res.status(404).json({ success: false, message: 'Business not found or unauthorized' });
    }

    if (await trialLimitReached(req.user)) {
      return res.status(403).json({ success: false, message: TRIAL_LIMIT_MESSAGE, trialLimitReached: true });
    }

    const detectedLanguage = await detectLanguage(content);
    const aiReply = await generateAIReply(content, rating, detectedLanguage, req.user, business.name, business.signature);
    if (!aiReply.success) {
      return res.status(503).json({ success: false, message: AI_UNAVAILABLE_MESSAGE });
    }
    const review = new Review({
      userId: req.user._id,
      businessId: business._id,
      reviewerName,
      reviewerEmail,
      rating,
      content,
      platform: platform || 'other',
      contentLanguage: detectedLanguage
    });
    const fraudResult = detectFakeReviewer(review);
    review.fraudScore = fraudResult.score;
    review.isFake = fraudResult.isFake;
    await review.save();

    const reply = new Reply({
      reviewId: review._id,
      userId: req.user._id,
      draft: aiReply.content,
      language: detectedLanguage,
      status: 'draft'
    });
    await reply.save();

    review.status = 'waiting_approval';
    await review.save();
    req.user.repliesUsed += 1;
    await req.user.save();

    res.status(201).json({
      success: true,
      data: {
        reviewId: review._id,
        replyId: reply._id,
        detectedLanguage,
        replyLanguage: aiReply.language,
        draft: reply.draft,
        isFake: review.isFake,
        fraudScore: review.fraudScore,
        fraudReasons: fraudResult.reasons,
        status: review.status
      }
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

app.get('/api/reviews/pending', auth, async (req, res) => {
  try {
    const allPending = await Review.find({ userId: req.user._id, status: 'waiting_approval' })
      .populate('businessId', 'name')
      .sort({ createdAt: -1 });

    // Clean up leftovers from businesses that were deleted earlier (their business no longer exists)
    const orphanIds = allPending.filter((r) => !r.businessId).map((r) => r._id);
    if (orphanIds.length) {
      await Reply.deleteMany({ reviewId: { $in: orphanIds } });
      await Review.deleteMany({ _id: { $in: orphanIds } });
    }
    const reviews = allPending.filter((r) => r.businessId);

    const reviewsWithReplies = await Promise.all(reviews.map(async (review) => {
      const reply = await Reply.findOne({ reviewId: review._id });
      return {
        ...review.toObject(),
        business: review.businessId,
        reply: reply ? {
          id: reply._id,
          draft: reply.draft,
          language: reply.language,
          status: reply.status
        } : null
      };
    }));
    res.json({ success: true, data: reviewsWithReplies });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

app.get('/api/reviews/history', auth, async (req, res) => {
  try {
    const reviews = await Review.find({ userId: req.user._id })
      .populate('businessId', 'name')
      .sort({ createdAt: -1 }).limit(50);
    const reviewsWithReplies = await Promise.all(reviews.map(async (review) => {
      const reply = await Reply.findOne({ reviewId: review._id });
      return {
        ...review.toObject(),
        business: review.businessId,
        reply: reply ? {
          id: reply._id,
          final: reply.final || reply.draft,
          language: reply.language,
          status: reply.status,
          sentAt: reply.sentAt
        } : null
      };
    }));
    res.json({ success: true, data: reviewsWithReplies });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

app.get('/api/reviews/:id', auth, async (req, res) => {
  try {
    const review = await Review.findOne({ _id: req.params.id, userId: req.user._id }).populate('businessId', 'name');
    if (!review) return res.status(404).json({ success: false, message: 'Review not found' });
    const reply = await Reply.findOne({ reviewId: review._id });
    res.json({ success: true, data: { review, reply } });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// ---------- REPLY ROUTES ----------
app.post('/api/replies/:id/approve', auth, async (req, res) => {
  try {
    const reply = await Reply.findById(req.params.id);
    if (!reply) return res.status(404).json({ success: false, message: 'Reply not found' });
    if (reply.userId.toString() !== req.user._id.toString()) return res.status(403).json({ success: false, message: 'Unauthorized' });
    reply.final = req.body.final || reply.draft;
    reply.status = 'approved';
    reply.approvedAt = new Date();
    await reply.save();

    // Post directly to Google when the business is connected through "Connect with Google".
    const review = await Review.findById(reply.reviewId);
    let postedToPlatform = false;
    if (review && review.googleReviewName) {
      try {
        await googleRouter.postReviewReply(req.user._id, review.googleReviewName, reply.final);
        postedToPlatform = true;
      } catch (postErr) {
        console.error('Post to Google failed:', postErr.message);
        const msg =
          postErr.code === 'NOT_CONNECTED'
            ? postErr.message
            : 'Reply saved, but Google did not accept it yet. Check your Google connection and try again.';
        return res.status(502).json({ success: false, message: msg, data: reply });
      }
    }

    await Review.findByIdAndUpdate(reply.reviewId, { status: 'sent' });
    reply.status = 'sent';
    reply.sentAt = new Date();
    await reply.save();
    res.json({
      success: true,
      message: postedToPlatform ? 'Reply posted on Google!' : 'Reply approved and sent!',
      data: reply,
      postedToPlatform,
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

app.put('/api/replies/:id/edit', auth, async (req, res) => {
  try {
    const { content } = req.body;
    const reply = await Reply.findById(req.params.id);
    if (!reply) return res.status(404).json({ success: false, message: 'Reply not found' });
    if (reply.userId.toString() !== req.user._id.toString()) return res.status(403).json({ success: false, message: 'Unauthorized' });
    if (!reply.editHistory) reply.editHistory = [];
    reply.editHistory.push(reply.draft);
    reply.draft = content;
    reply.status = 'edited';
    await reply.save();
    res.json({ success: true, message: 'Reply updated', data: reply });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

app.post('/api/replies/:id/regenerate', auth, async (req, res) => {
  try {
    const reply = await Reply.findById(req.params.id);
    if (!reply) return res.status(404).json({ success: false, message: 'Reply not found' });
    if (reply.userId.toString() !== req.user._id.toString()) return res.status(403).json({ success: false, message: 'Unauthorized' });
    const review = await Review.findById(reply.reviewId);
    if (!review) return res.status(404).json({ success: false, message: 'Review not found' });
    if (await trialLimitReached(req.user)) {
      return res.status(403).json({ success: false, message: TRIAL_LIMIT_MESSAGE, trialLimitReached: true });
    }
    const targetLanguage = req.body.language || review.contentLanguage || 'en-US';
    const replyBusiness = await Business.findById(review.businessId).select('name signature');
    const newReply = await generateAIReply(review.content, review.rating, targetLanguage, req.user, replyBusiness ? replyBusiness.name : '', replyBusiness ? replyBusiness.signature : '');
    if (!newReply.success) {
      return res.status(503).json({ success: false, message: AI_UNAVAILABLE_MESSAGE });
    }
    reply.draft = newReply.content;
    reply.language = targetLanguage;
    reply.status = 'draft';
    await reply.save();
    res.json({ success: true, message: 'New reply generated', data: { draft: reply.draft, language: reply.language } });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

app.post('/api/replies/:id/reject', auth, async (req, res) => {
  try {
    const reply = await Reply.findById(req.params.id);
    if (!reply) return res.status(404).json({ success: false, message: 'Reply not found' });
    if (reply.userId.toString() !== req.user._id.toString()) return res.status(403).json({ success: false, message: 'Unauthorized' });
    reply.status = 'rejected';
    await reply.save();
    await Review.findByIdAndUpdate(reply.reviewId, { status: 'rejected' });
    res.json({ success: true, message: 'Reply rejected', data: reply });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// ---------- DASHBOARD ----------
app.get('/api/dashboard/stats', auth, async (req, res) => {
  try {
    const userId = req.user._id;
    const totalReviews = await Review.countDocuments({ userId });
    const pendingReviews = await Review.countDocuments({ userId, status: 'waiting_approval' });
    const sentReviews = await Review.countDocuments({ userId, status: 'sent' });
    const fakeReviews = await Review.countDocuments({ userId, isFake: true });
    const repliesUsed = req.user.repliesUsed;
    const limit = req.user.monthlyLimit;
    const firstDayOfMonth = new Date(new Date().getFullYear(), new Date().getMonth(), 1);
    const reviewsThisMonth = await Review.countDocuments({ userId, createdAt: { $gte: firstDayOfMonth } });
    const trialEnds = req.user.trialEnds;
    res.json({
      success: true,
      data: {
        totalReviews,
        pendingReviews,
        sentReviews,
        fakeReviews,
        repliesUsed,
        monthlyLimit: limit,
        remainingReplies: Math.max(0, limit - repliesUsed),
        reviewsThisMonth,
        trialDaysLeft: trialEnds ? Math.max(0, Math.ceil((trialEnds - new Date()) / (1000 * 60 * 60 * 24))) : 0,
        isTrialActive: !!trialEnds && trialEnds > new Date(),
        isSubscribed: hasActiveSubscription(req.user),
        subscriptionPlan: req.user.subscriptionPlan,
        preferredLanguage: req.user.preferredLanguage,
        supportedLanguages: SUPPORTED_LANGUAGES
      }
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

app.get('/api/languages', (req, res) => {
  res.json({ success: true, data: SUPPORTED_LANGUAGES });
});

// ---------- PLANS ----------
// Prices and features match the app (15 / 30 / 79 USD per month).
app.get('/api/plans', async (req, res) => {
  try {
    const plans = [
      { id: 'single', name: 'Single', price: 15, currency: 'USD', features: ['1 Business', 'Unlimited Replies', 'All Languages', 'Email Support'] },
      { id: 'pro', name: 'Pro', price: 30, currency: 'USD', features: ['5 Businesses', 'Unlimited Replies', 'All Languages', 'Priority Support'] },
      { id: 'business', name: 'Business', price: 79, currency: 'USD', features: ['Unlimited Businesses', 'Unlimited Replies', 'All Languages', '24/7 Support'] }
    ];
    res.json({ success: true, data: plans });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// ---------- SUBSCRIPTION (status, checkout-url, change-plan, cancel) ----------
app.use('/api/user/subscription', subscriptionRouter);

// ---------- REVIEW WEBHOOK (now requires a shared secret) ----------
app.post('/api/webhook/review', async (req, res) => {
  try {
    const secret = process.env.REVIEW_WEBHOOK_SECRET;
    const provided = req.get('x-webhook-secret') || '';
    if (!secret || !safeEqual(provided, secret)) {
      return res.status(401).json({ success: false, message: 'Unauthorized' });
    }

    const { platform, data } = req.body;
    const user = await User.findOne({ businessEmail: data.businessEmail });
    if (!user) return res.status(404).json({ success: false, message: 'Business not found' });

    const detectedLanguage = await detectLanguage(data.content);
    const hookBusiness = await Business.findById(data.businessId).select('name signature');
    const aiReply = await generateAIReply(data.content, data.rating, detectedLanguage, user, hookBusiness ? hookBusiness.name : '', hookBusiness ? hookBusiness.signature : '');
    if (!aiReply.success) {
      return res.status(503).json({ success: false, message: AI_UNAVAILABLE_MESSAGE });
    }
    const review = new Review({
      userId: user._id,
      businessId: data.businessId,
      reviewerName: data.reviewerName,
      reviewerEmail: data.reviewerEmail,
      rating: data.rating,
      content: data.content,
      platform,
      contentLanguage: detectedLanguage
    });
    const fraudResult = detectFakeReviewer(review);
    review.fraudScore = fraudResult.score;
    review.isFake = fraudResult.isFake;
    await review.save();

    const reply = new Reply({
      reviewId: review._id,
      userId: user._id,
      draft: aiReply.content,
      language: detectedLanguage,
      status: 'draft'
    });
    await reply.save();
    review.status = 'waiting_approval';
    await review.save();
    res.json({ success: true, message: 'Review received and processed', data: { reviewId: review._id, replyId: reply._id, detectedLanguage, replyLanguage: aiReply.language } });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// ---------- PAYMENT WEBHOOKS: /api/webhooks/paddle and /api/webhooks/revenuecat ----------
app.use('/api/webhooks', paymentsRouter);

// ---------- GOOGLE CONNECT (OAuth, link locations, post replies) ----------
app.use('/api/google', googleRouter);

// ============ START SERVER ============
const PORT = process.env.PORT || 5000;
app.listen(PORT, '0.0.0.0', () => {
  console.log(`
╔══════════════════════════════════════════════════════════════╗
║   🌍 AstarsD SYSTEM                                          ║
║   🤖 AI AUTO-REPLIES IN 11 LANGUAGES                         ║
║   🌐 Live at: https://astarsd.onrender.com                   ║
║   ✉️  Emails from: ${process.env.EMAIL_USER || 'support@astarsd.app'}   ║
║   📅 Status: RUNNING                                         ║
║   💳 Subscriptions: Paddle + App Store + Google Play         ║
║   🏢 Multi-Business: ENABLED                                 ║
║   🔄 Auto-Sync: ENABLED                                      ║
╚══════════════════════════════════════════════════════════════╝
  `);
});