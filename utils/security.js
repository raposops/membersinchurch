const crypto = require('crypto');

/**
 * Cabeçalhos HTTP defensivos (sem precisar de dependência externa).
 */
function securityHeadersMiddleware(req, res, next) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('X-XSS-Protection', '0');
  res.setHeader('Permissions-Policy', 'geolocation=(self), camera=(self), microphone=()');
  if (process.env.NODE_ENV === 'production') {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
  next();
}

/**
 * Rate limiter leve em memória por IP para proteger rotas de autenticação e recuperação de senha.
 */
function createRateLimiter({ windowMs = 15 * 60 * 1000, max = 20, message = 'Muitas tentativas. Aguarde alguns minutos e tente novamente.' } = {}) {
  const hits = new Map();

  // Limpeza periódica para evitar acúmulo em memória
  const timer = setInterval(() => {
    const agora = Date.now();
    for (const [key, entry] of hits.entries()) {
      if (entry.resetAt <= agora) hits.delete(key);
    }
  }, Math.min(windowMs, 5 * 60 * 1000));
  if (typeof timer.unref === 'function') timer.unref();

  return function rateLimitMiddleware(req, res, next) {
    const ip = req.ip || (req.connection && req.connection.remoteAddress) || 'unknown';
    const key = `${ip}:${req.path}`;
    const agora = Date.now();
    let entry = hits.get(key);

    if (!entry || entry.resetAt <= agora) {
      entry = { count: 0, resetAt: agora + windowMs };
      hits.set(key, entry);
    }

    entry.count += 1;
    res.setHeader('X-RateLimit-Limit', String(max));
    res.setHeader('X-RateLimit-Remaining', String(Math.max(0, max - entry.count)));

    if (entry.count > max) {
      const retrySec = Math.max(1, Math.ceil((entry.resetAt - agora) / 1000));
      res.setHeader('Retry-After', String(retrySec));
      if (req.headers.accept && req.headers.accept.includes('application/json')) {
        return res.status(429).json({ error: message });
      }
      return res.status(429).send(message);
    }

    return next();
  };
}

/**
 * Retorna o segredo de sessão do .env ou gera um segredo aleatório seguro em runtime
 * (evitando chaves previsíveis como 'chave-secreta').
 */
function getSessionSecret() {
  const envSecret = (process.env.SESSION_SECRET || '').trim();
  if (envSecret && envSecret.length >= 16 && envSecret !== 'chave-secreta' && envSecret !== 'troque-por-uma-chave-forte') {
    return envSecret;
  }
  console.warn('[Segurança] SESSION_SECRET não definida ou fraca no .env — usando segredo aleatório temporário nesta execução.');
  return crypto.randomBytes(32).toString('hex');
}

/**
 * Escapa caracteres HTML para interpolação segura em templates de e-mail.
 */
function escapeHtml(val) {
  return String(val || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Valida imagem base64 vinda da câmera (somente PNG/JPEG/WEBP, até 5 MB).
 */
function parseSafeBase64Image(dataUrl) {
  if (typeof dataUrl !== 'string') return null;
  const match = /^data:image\/(png|jpeg|jpg|webp);base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl.trim());
  if (!match) return null;
  const ext = match[1] === 'jpeg' ? 'jpg' : match[1];
  const buf = Buffer.from(match[2], 'base64');
  if (!buf.length || buf.length > 5 * 1024 * 1024) return null;
  return { ext, buffer: buf };
}

module.exports = {
  securityHeadersMiddleware,
  createRateLimiter,
  getSessionSecret,
  escapeHtml,
  parseSafeBase64Image
};
