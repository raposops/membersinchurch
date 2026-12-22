const fs = require('fs');
const path = require('path');

const MIME_BY_EXT = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain; charset=utf-8',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
};

function normalizarChave(rawPath) {
  let s = String(rawPath || '').replace(/\\/g, '/').trim();
  s = s.replace(/^\/+/, '');
  if (s.startsWith('uploads/')) s = s.slice('uploads/'.length);
  if (!s || s.includes('..') || s.includes('\0')) return null;
  return s;
}

function detectarMime(chaveOuArquivo, fallbackMime) {
  if (fallbackMime && typeof fallbackMime === 'string' && fallbackMime !== 'application/octet-stream') {
    return fallbackMime;
  }
  const ext = path.extname(String(chaveOuArquivo || '')).toLowerCase();
  return MIME_BY_EXT[ext] || 'application/octet-stream';
}

async function salvarBufferNoBanco(pgPool, urlOuChave, buffer, mimeType) {
  const chave = normalizarChave(urlOuChave);
  if (!chave || !buffer || !buffer.length) return false;
  const mime = detectarMime(chave, mimeType);
  await pgPool.query(
    `INSERT INTO public.arquivos_upload (chave, mime_type, tamanho, conteudo, criado_em)
     VALUES ($1, $2, $3, $4, NOW())
     ON CONFLICT (chave) DO UPDATE SET
       mime_type = EXCLUDED.mime_type,
       tamanho = EXCLUDED.tamanho,
       conteudo = EXCLUDED.conteudo,
       criado_em = NOW()`,
    [chave, mime, buffer.length, buffer]
  );
  return true;
}

async function salvarArquivoDiscoNoBanco(pgPool, caminhoDisco, urlOuChave, mimeType) {
  if (!caminhoDisco || !fs.existsSync(caminhoDisco)) return false;
  const buffer = fs.readFileSync(caminhoDisco);
  return salvarBufferNoBanco(pgPool, urlOuChave, buffer, mimeType);
}

async function obterBufferUpload(pgPool, urlOuChave) {
  const chave = normalizarChave(urlOuChave);
  if (!chave) return null;

  // Tenta primeiro no disco local (public/uploads e uploads)
  const candidatos = [
    path.join(__dirname, '..', 'public', 'uploads', chave),
    path.join(__dirname, '..', 'uploads', chave)
  ];
  for (const p of candidatos) {
    if (fs.existsSync(p) && fs.statSync(p).isFile()) {
      return {
        buffer: fs.readFileSync(p),
        mimeType: detectarMime(chave)
      };
    }
  }

  // Fallback persistente no PostgreSQL/Supabase
  const r = await pgPool.query(
    'SELECT conteudo, mime_type FROM public.arquivos_upload WHERE chave = $1 LIMIT 1',
    [chave]
  );
  if (r.rows.length === 0) return null;
  return {
    buffer: r.rows[0].conteudo,
    mimeType: r.rows[0].mime_type || detectarMime(chave)
  };
}

/**
 * Middleware Express montado em `/uploads` após express.static:
 * se o arquivo não existir no disco do container (ex.: após deploy no EasyPanel),
 * busca automaticamente em `public.arquivos_upload` no Supabase e serve com cache.
 */
function criarMiddlewareServirUploads(pgPool) {
  return async (req, res, next) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next();
    let decoded = req.path || '';
    try {
      decoded = decodeURIComponent(decoded);
    } catch (e) {
      return res.status(400).end();
    }

    const chave = normalizarChave(decoded);
    if (!chave) return next();

    try {
      const r = await pgPool.query(
        'SELECT conteudo, mime_type, tamanho FROM public.arquivos_upload WHERE chave = $1 LIMIT 1',
        [chave]
      );
      if (r.rows.length === 0) return next();

      const row = r.rows[0];
      res.setHeader('Content-Type', row.mime_type || detectarMime(chave));
      res.setHeader('Content-Length', String(row.tamanho || row.conteudo.length));
      res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      if (req.method === 'HEAD') return res.status(200).end();
      return res.status(200).send(row.conteudo);
    } catch (err) {
      console.error('Erro ao servir upload do banco:', err.message);
      return next();
    }
  };
}

module.exports = {
  normalizarChave,
  detectarMime,
  salvarBufferNoBanco,
  salvarArquivoDiscoNoBanco,
  obterBufferUpload,
  criarMiddlewareServirUploads
};
