import { Router, Response } from 'express';
import rateLimit from 'express-rate-limit';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import crypto from 'crypto';
import { User } from '../models/User';
import { RefreshToken } from '../models/RefreshToken';
import { authenticate, AuthRequest } from '../middleware/auth';
import { getEnv } from '../config/env';
import { AuditLog } from '../models/AuditLog';
import { validatePasswordStrength } from '../utils/password.util';
import { issuePasswordLink, consumePasswordToken } from '../services/accountTokens';
import { queueAccountEmail } from '../services/bookingEmails';

const router = Router();

const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: Number(process.env.LOGIN_RATE_LIMIT) || 5,
  message: { error: 'Trop de tentatives de connexion. Réessayez dans 15 minutes.' },
  standardHeaders: true,
  legacyHeaders: false,
});

// Single source of truth for the signing secret (validated, no hardcoded fallback).
const jwtSecret = () => getEnv().JWT_SECRET;
// Access token is the primary auth channel (sent as a Bearer header that
// survives cross-port deployments where httpOnly cookies are fragile). Keep
// it long-lived by default so admins/owners are never bounced mid-edit;
// silent refresh on the client keeps it rotating. Override via env if needed.
const ACCESS_EXPIRY = process.env.ACCESS_TOKEN_EXPIRY || '7d';
const REFRESH_EXPIRY_DAYS = Number(process.env.REFRESH_TOKEN_EXPIRY_DAYS || 30);
const COOKIE_NAME = 'refreshToken';

/** Convert a jwt-style duration string (e.g. "7d", "15m", "900s") to seconds. */
function expiryToSeconds(v: string): number {
  const m = /^(\d+)\s*([smhd])?$/.exec(String(v).trim());
  if (!m) return 7 * 24 * 60 * 60;
  const n = parseInt(m[1], 10);
  switch (m[2]) {
    case 's': return n;
    case 'm': return n * 60;
    case 'h': return n * 3600;
    case 'd': return n * 86400;
    default: return n; // bare number = seconds
  }
}
const ACCESS_EXPIRY_SECONDS = expiryToSeconds(ACCESS_EXPIRY);

// Cookie security is opt-in via env so the refresh cookie also works over
// plain HTTP deployments (a `secure` cookie is silently dropped over HTTP).
// Set COOKIE_SECURE=true once the site is served over HTTPS.
const COOKIE_SECURE = process.env.COOKIE_SECURE === 'true';
const COOKIE_SAMESITE = (process.env.COOKIE_SAMESITE as 'lax' | 'strict' | 'none') || 'lax';

function isValidEmail(email: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

function setRefreshCookie(res: Response, token: string) {
  const maxAge = REFRESH_EXPIRY_DAYS * 24 * 60 * 60 * 1000;
  res.cookie(COOKIE_NAME, token, {
    httpOnly: true,
    secure: COOKIE_SECURE,
    sameSite: COOKIE_SAMESITE,
    maxAge,
    path: '/',
  });
}

function clearRefreshCookie(res: Response) {
  res.clearCookie(COOKIE_NAME, { path: '/' });
}

// POST /api/auth/register and POST /api/auth/signup (body.name accepted as fullName)
const registerLimiter = rateLimit({ windowMs: 60 * 60 * 1000, max: Number(process.env.REGISTER_LIMIT) || 10, standardHeaders: true, legacyHeaders: false, message: { error: 'Trop de créations de compte. Réessayez plus tard.' } });

router.post(['/register', '/signup'], registerLimiter, async (req, res) => {
  try {
    let { fullName, email, password } = req.body;
    const rawPhone = typeof req.body?.phone === 'string' ? req.body.phone.trim() : '';
    if (!fullName && req.body.name) fullName = req.body.name;

    if (!fullName || typeof fullName !== 'string' || !fullName.trim()) {
      return res.status(400).json({ error: 'Le nom complet est obligatoire.' });
    }
    if (!email || typeof email !== 'string' || !email.trim()) {
      return res.status(400).json({ error: "L'email est obligatoire." });
    }
    if (!isValidEmail(email.trim())) {
      return res.status(400).json({ error: 'Adresse email invalide.' });
    }
    if (!password || typeof password !== 'string') {
      return res.status(400).json({ error: 'Le mot de passe est obligatoire.' });
    }
    // Same strength policy as password reset / change.
    const strength = validatePasswordStrength(password);
    if (!strength.valid) {
      return res.status(400).json({ error: strength.errors[0] ?? 'Mot de passe trop faible.', errors: strength.errors });
    }
    let phone: string | undefined;
    if (rawPhone) {
      const digits = rawPhone.replace(/[\s().-]/g, '');
      // Tunisia: 8 digits (optionally +216 / 00216), or an international number (+ and 8–15 digits).
      if (!/^(?:(?:\+|00)216)?[2-9]\d{7}$/.test(digits) && !/^\+\d{8,15}$/.test(digits)) {
        return res.status(400).json({ error: 'Numéro de téléphone invalide.', field: 'phone' });
      }
      phone = digits;
    }

    const emailLower = email.trim().toLowerCase();
    const existingUser = await User.findOne({ email: emailLower });
    if (existingUser) {
      return res.status(409).json({ error: 'Un compte existe déjà avec cet email.' });
    }

    // Only CUSTOMER can self-register; ADMIN is created by seed
    const allowedRole = 'CUSTOMER';

    const passwordHash = await bcrypt.hash(password, 12);
    const user = new User({
      fullName: fullName.trim().slice(0, 120),
      email: emailLower,
      phone,
      passwordHash,
      role: allowedRole,
    });
    await user.save();

    const accessToken = jwt.sign(
      { userId: user._id.toString(), role: user.role },
      jwtSecret(),
      { expiresIn: ACCESS_EXPIRY } as jwt.SignOptions
    );
    const refreshTokenValue = crypto.randomBytes(40).toString('hex');
    const refreshTokenDoc = new RefreshToken({
      userId: user._id,
      token: refreshTokenValue,
      expiresAt: new Date(Date.now() + REFRESH_EXPIRY_DAYS * 24 * 60 * 60 * 1000),
    });
    await refreshTokenDoc.save();
    setRefreshCookie(res, refreshTokenValue);

    res.status(201).json({
      message: 'Compte créé avec succès',
      accessToken,
      expiresIn: ACCESS_EXPIRY_SECONDS,
      user: {
        id: user._id,
        fullName: user.fullName,
        email: user.email,
        role: user.role,
      },
    });
  } catch (error) {
    console.error('Error creating user:', error);
    res.status(500).json({ error: 'Erreur lors de la création du compte.' });
  }
});

// POST /api/auth/login (rate limited)
router.post('/login', loginLimiter, async (req, res) => {
  try {
    const { email, password } = req.body;
    if (!email || !password) {
      return res.status(400).json({ error: 'Email et mot de passe sont obligatoires.' });
    }

    const user = await User.findOne({ email: email.toLowerCase() });
    if (!user) {
      return res.status(401).json({ error: 'Email ou mot de passe incorrect.' });
    }

    const valid = await bcrypt.compare(password, user.passwordHash);
    if (!valid) {
      return res.status(401).json({ error: 'Email ou mot de passe incorrect.' });
    }
    if ((user as any).isActive === false) {
      return res.status(403).json({ error: 'Ce compte est suspendu. Contactez le support Exploria360.', code: 'ACCOUNT_SUSPENDED' });
    }

    const accessToken = jwt.sign(
      { userId: user._id.toString(), role: user.role },
      jwtSecret(),
      { expiresIn: ACCESS_EXPIRY } as jwt.SignOptions
    );
    const refreshTokenValue = crypto.randomBytes(40).toString('hex');
    await RefreshToken.create({
      userId: user._id,
      token: refreshTokenValue,
      expiresAt: new Date(Date.now() + REFRESH_EXPIRY_DAYS * 24 * 60 * 60 * 1000),
    });
    setRefreshCookie(res, refreshTokenValue);

    res.json({
      message: 'Connexion réussie',
      accessToken,
      expiresIn: ACCESS_EXPIRY_SECONDS,
      user: {
        id: user._id,
        fullName: user.fullName,
        email: user.email,
        role: user.role,
      },
    });
  } catch (error) {
    console.error('Error logging in:', error);
    res.status(500).json({ error: 'Erreur de connexion.' });
  }
});

// POST /api/auth/refresh — rotate refresh token, return new access token
router.post('/refresh', async (req, res) => {
  try {
    const token = req.cookies?.[COOKIE_NAME];
    if (!token) {
      return res.status(401).json({ error: 'Refresh token manquant.' });
    }

    const stored = await RefreshToken.findOne({ token });
    if (!stored || stored.expiresAt < new Date()) {
      if (stored) await RefreshToken.deleteOne({ _id: stored._id });
      clearRefreshCookie(res);
      return res.status(401).json({ error: 'Session expirée. Veuillez vous reconnecter.' });
    }

    const user = await User.findById((stored as any).userId);
    if (!user || (user as any).isActive === false) {
      await RefreshToken.deleteOne({ _id: stored._id });
      clearRefreshCookie(res);
      return res.status(401).json({ error: 'Utilisateur introuvable.' });
    }

    // Rotate: delete old refresh token, issue new one
    await RefreshToken.deleteOne({ _id: stored._id });
    const newRefresh = crypto.randomBytes(40).toString('hex');
    await RefreshToken.create({
      userId: user._id,
      token: newRefresh,
      expiresAt: new Date(Date.now() + REFRESH_EXPIRY_DAYS * 24 * 60 * 60 * 1000),
    });
    setRefreshCookie(res, newRefresh);

    const accessToken = jwt.sign(
      { userId: user._id.toString(), role: user.role },
      jwtSecret(),
      { expiresIn: ACCESS_EXPIRY } as jwt.SignOptions
    );

    res.json({
      accessToken,
      expiresIn: ACCESS_EXPIRY_SECONDS,
      user: {
        id: user._id,
        fullName: user.fullName,
        email: user.email,
        role: user.role,
      },
    });
  } catch (error) {
    console.error('Error refreshing token:', error);
    res.status(500).json({ error: 'Erreur de renouvellement de session.' });
  }
});

// GET /api/auth/me — current user (requires valid token)
router.get('/me', authenticate, async (req: AuthRequest, res) => {
  try {
    if (!req.userId) return res.status(401).json({ error: 'Non authentifié.' });
    const user = await User.findById(req.userId).select('-passwordHash');
    if (!user) return res.status(404).json({ error: 'Utilisateur introuvable.' });
    res.json({
      id: user._id,
      fullName: user.fullName,
      email: user.email,
      role: user.role,
      createdAt: user.createdAt,
    });
  } catch (error) {
    console.error('Error fetching me:', error);
    res.status(500).json({ error: 'Erreur lors de la récupération du profil.' });
  }
});

/* ── password reset / first-login setup ───────────────────────── */
const resetLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 8, standardHeaders: true, legacyHeaders: false, message: { error: 'Trop de demandes. Réessayez plus tard.' } });

// POST /api/auth/forgot-password — always answers 200 (no account enumeration)
router.post('/forgot-password', resetLimiter, async (req, res) => {
  const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
  const generic = { message: 'Si un compte existe pour cet e-mail, un lien de réinitialisation vient d’être envoyé.' };
  if (!email || email.length > 160 || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return res.json(generic);
  try {
    const user = await User.findOne({ email }).select('_id email fullName isActive').lean();
    if (user && (user as any).isActive !== false) {
      const link = await issuePasswordLink((user as any)._id, 2);
      await queueAccountEmail({
        key: `reset:${String((user as any)._id)}:${link.expiresAt.getTime()}`,
        to: (user as any).email,
        subject: 'Réinitialisation de votre mot de passe Exploria360',
        heading: 'Réinitialiser votre mot de passe',
        intro: `Bonjour ${(user as any).fullName ?? ''}, une réinitialisation du mot de passe a été demandée pour votre compte. Ce lien est valable 2 heures et ne peut servir qu’une fois.`,
        ctaLabel: 'Choisir un nouveau mot de passe',
        ctaUrl: link.url,
        note: 'Si vous n’êtes pas à l’origine de cette demande, ignorez ce message : votre mot de passe actuel reste inchangé.',
      });
    }
  } catch (error) {
    console.error('forgot-password failed:', String(error));
  }
  return res.json(generic);
});

// POST /api/auth/reset-password { token, password }
router.post('/reset-password', resetLimiter, async (req, res) => {
  const { token, password } = req.body ?? {};
  const strength = validatePasswordStrength(typeof password === 'string' ? password : '');
  if (!strength.valid) return res.status(400).json({ error: strength.errors[0] ?? 'Mot de passe trop faible.', errors: strength.errors });
  try {
    const userId = await consumePasswordToken(token);
    if (!userId) return res.status(400).json({ error: 'Lien invalide ou expiré. Demandez un nouveau lien.' });
    const passwordHash = await bcrypt.hash(password, 12);
    await User.updateOne({ _id: userId }, { $set: { passwordHash, emailVerified: true } });
    await RefreshToken.deleteMany({ userId }); // every existing session is closed
    await AuditLog.create({ userId, action: 'PASSWORD_RESET', entityType: 'user', entityId: userId, ipAddress: req.ip, timestamp: new Date() }).catch(() => undefined);
    return res.json({ message: 'Mot de passe mis à jour. Vous pouvez vous connecter.' });
  } catch (error) {
    console.error('reset-password failed:', String(error));
    return res.status(500).json({ error: 'Réinitialisation impossible.' });
  }
});

// POST /api/auth/change-password { currentPassword, newPassword } (signed in)
router.post('/change-password', authenticate, resetLimiter, async (req: AuthRequest, res) => {
  const { currentPassword, newPassword } = req.body ?? {};
  const strength = validatePasswordStrength(typeof newPassword === 'string' ? newPassword : '');
  if (!strength.valid) return res.status(400).json({ error: strength.errors[0] ?? 'Mot de passe trop faible.', errors: strength.errors });
  try {
    const user = await User.findById(req.userId);
    if (!user || typeof currentPassword !== 'string' || !(await bcrypt.compare(currentPassword, user.passwordHash))) {
      return res.status(400).json({ error: 'Mot de passe actuel incorrect.' });
    }
    user.passwordHash = await bcrypt.hash(newPassword, 12);
    await user.save();
    const keep = req.cookies?.[COOKIE_NAME];
    await RefreshToken.deleteMany({ userId: user._id, ...(keep ? { token: { $ne: keep } } : {}) }); // other sessions closed
    await AuditLog.create({ userId: user._id, action: 'PASSWORD_CHANGE', entityType: 'user', entityId: user._id, ipAddress: req.ip, timestamp: new Date() }).catch(() => undefined);
    return res.json({ message: 'Mot de passe modifié.' });
  } catch (error) {
    console.error('change-password failed:', String(error));
    return res.status(500).json({ error: 'Modification impossible.' });
  }
});

// POST /api/auth/logout — no auth required so an expired session can still
// be cleanly torn down (deletes the refresh token by its cookie value).
router.post('/logout', async (req: AuthRequest, res) => {
  try {
    const token = req.cookies?.[COOKIE_NAME];
    if (token) {
      await RefreshToken.deleteOne({ token });
    }
    clearRefreshCookie(res);
    res.json({ message: 'Déconnexion réussie.' });
  } catch (error) {
    clearRefreshCookie(res);
    res.json({ message: 'Déconnexion réussie.' });
  }
});

export default router;
