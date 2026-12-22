const express = require('express');
const path = require('path');
const fs = require('fs');
const multer = require('multer');
const PDFDocument = require('pdfkit');
const permissoes = require('../utils/permissoes');
const uploadsHelper = require('../utils/uploads');

const router = express.Router();

// Garante pasta para upload de cifras
const cifrasDir = path.join(__dirname, '..', 'public', 'uploads', 'cifras');
fs.mkdirSync(cifrasDir, { recursive: true });

const cifraStorage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, cifrasDir),
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname || '').toLowerCase();
    const safeBase = path
      .basename(file.originalname || 'cifra', ext)
      .replace(/[^a-zA-Z0-9_-]/g, '_')
      .slice(0, 40);
    cb(null, `${safeBase}-${Date.now()}${ext}`);
  }
});

const uploadCifra = multer({
  storage: cifraStorage,
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const allowed = ['.pdf', '.txt', '.doc', '.docx', '.png', '.jpg', '.jpeg'];
    const ext = path.extname(file.originalname || '').toLowerCase();
    if (allowed.includes(ext)) return cb(null, true);
    cb(new Error('Formato de arquivo não suportado. Envie PDF, TXT, DOC/DOCX ou imagem.'));
  }
});

const MOMENTOS = [
  { key: 'adoracao', label: 'Momento de Adoração', desc: 'Abertura e canções de louvor e adoração' },
  { key: 'ofertas', label: 'Momento das Ofertas', desc: 'Canções durante dízimos e ofertas' },
  { key: 'ministracao_final', label: 'Ministração Final', desc: 'Apelo, ceia e encerramento do culto' }
];

const FUNCOES_EQUIPE = [
  'Ministro de Louvor',
  'Vocal',
  'Violão',
  'Guitarra',
  'Contrabaixo',
  'Teclado',
  'Bateria',
  'Percussão',
  'Sax / Sopro',
  'Sonoplastia / Mesa de Som',
  'Projeção / Mídia',
  'Outro'
];

const TONS = [
  'C', 'C#', 'Db', 'D', 'D#', 'Eb', 'E', 'F', 'F#', 'Gb', 'G', 'G#', 'Ab', 'A', 'A#', 'Bb', 'B',
  'Cm', 'C#m', 'Dm', 'D#m', 'Ebm', 'Em', 'Fm', 'F#m', 'Gm', 'G#m', 'Am', 'A#m', 'Bbm', 'Bm'
];

// Transposição simples de acordes em texto (para geração de PDF transposto)
const CHROMATIC_SHARP = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
const FLAT_TO_SHARP = { Db: 'C#', Eb: 'D#', Gb: 'F#', Ab: 'G#', Bb: 'A#' };

function transposeNote(note, semitones) {
  const norm = FLAT_TO_SHARP[note] || note;
  const idx = CHROMATIC_SHARP.indexOf(norm);
  if (idx === -1) return note;
  const next = (idx + semitones + 120) % 12;
  return CHROMATIC_SHARP[next];
}

function transposeChordLine(line, semitones) {
  if (!semitones) return line;
  const trimmed = line.trim();
  if (!trimmed) return line;
  // Verifica se a linha parece uma linha de acordes (maioria dos tokens são acordes válidos)
  const tokens = trimmed.split(/\s+/);
  const chordRe = /^[A-G][#b]?(m|maj|min|dim|aug|sus|add)?[0-9]*(\([#b0-9,+]+\))?(\/[A-G][#b]?)?$/;
  const chordCount = tokens.filter(t => chordRe.test(t)).length;
  if (chordCount === 0 || chordCount / tokens.length < 0.6) return line;

  return line.replace(/(^|\s)([A-G][#b]?)((?:m|maj|min|dim|aug|sus|add)?[0-9]*(?:\([#b0-9,+]+\))?)(?:\/([A-G][#b]?))?(?=\s|$)/g,
    (_, lead, root, suffix, bass) => {
      const newRoot = transposeNote(root, semitones);
      const newBass = bass ? '/' + transposeNote(bass, semitones) : '';
      return `${lead}${newRoot}${suffix}${newBass}`;
    }
  );
}

function transposeText(text, semitones) {
  if (!text || !semitones) return text || '';
  return text
    .split(/\r?\n/)
    .map(line => transposeChordLine(line, semitones))
    .join('\n');
}

function getAdminId(req) {
  return req.session.adminId || (req.session.usuario && req.session.usuario.admin_id) || null;
}

function isLiderLouvor(req) {
  return permissoes.podeLiderarLouvor(req);
}

function requireAuth(req, res, next) {
  if (req.session.adminId || req.session.usuarioId) return next();
  return res.redirect('/login_usuario');
}

async function usuarioCadastradoNoLouvor(pgPool, req) {
  if (req.session.adminId) return true;
  if (permissoes.podeAcessarLouvorSync(req)) return true;
  const efetivos = await permissoes.resolverCargosEfetivos(pgPool, req);
  return efetivos.includes('louvor') || efetivos.includes('membro_louvor');
}

function requireLider(req, res, next) {
  if (isLiderLouvor(req)) return next();
  return res.status(403).render('acesso_negado', {
    mensagem: 'Esta ação é restrita ao Administrador ou ao Líder de Louvor.'
  });
}

async function getNomeIgreja(pgPool, adminId) {
  const res = await pgPool.query('SELECT nome_igreja FROM public.admins WHERE id = $1', [adminId]);
  return res.rows[0]?.nome_igreja || 'Sua Igreja';
}

module.exports = function createLouvorRouter(pgPool) {
  router.use(requireAuth);
  router.use(async (req, res, next) => {
    try {
      const permitido = await usuarioCadastradoNoLouvor(pgPool, req);
      if (!permitido) {
        return res.status(403).render('acesso_negado', {
          mensagem: 'O módulo de Louvor é exclusivo para Administradores e usuários cadastrados no Ministério de Louvor.'
        });
      }
      res.locals.isLiderLouvor = isLiderLouvor(req);
      res.locals.MOMENTOS = MOMENTOS;
      res.locals.FUNCOES_EQUIPE = FUNCOES_EQUIPE;
      res.locals.TONS = TONS;
      next();
    } catch (err) {
      console.error('Erro ao verificar permissão do Louvor:', err);
      return res.status(500).send('Erro ao verificar permissão de acesso.');
    }
  });

  // =========================================================================
  // 1. PAINEL PRINCIPAL DO LOUVOR
  // =========================================================================
  router.get('/', async (req, res) => {
    const adminId = getAdminId(req);
    if (!adminId) return res.redirect('/');

    try {
      const [nomeIgreja, setlistsRes, statsMusicas, statsEquipe, statsPendentes] = await Promise.all([
        getNomeIgreja(pgPool, adminId),
        pgPool.query(
          `SELECT s.*,
            (SELECT COUNT(*) FROM public.setlist_musicas sm WHERE sm.setlist_id = s.id) AS total_musicas,
            (SELECT COUNT(*) FROM public.setlist_escala se WHERE se.setlist_id = s.id) AS total_escalados,
            (SELECT COUNT(*) FROM public.setlist_escala se WHERE se.setlist_id = s.id AND se.status = 'confirmado') AS total_confirmados,
            (SELECT COUNT(*) FROM public.setlist_escala se WHERE se.setlist_id = s.id AND se.status = 'pendente') AS total_pendentes
           FROM public.setlists s
           WHERE s.admin_id = $1
           ORDER BY s.data_culto DESC, s.id DESC`,
          [adminId]
        ),
        pgPool.query('SELECT COUNT(*) AS total FROM public.musicas WHERE admin_id = $1', [adminId]),
        pgPool.query('SELECT COUNT(*) AS total FROM public.equipe_louvor WHERE admin_id = $1 AND ativo = true', [adminId]),
        pgPool.query(
          `SELECT COUNT(*) AS total
           FROM public.setlist_escala se
           JOIN public.setlists s ON s.id = se.setlist_id
           WHERE s.admin_id = $1 AND se.status = 'pendente' AND s.data_culto >= CURRENT_DATE`,
          [adminId]
        )
      ]);

      const hoje = new Date();
      hoje.setHours(0, 0, 0, 0);
      const setlists = setlistsRes.rows;
      const proximosCultos = setlists
        .filter(s => s.data_culto && new Date(s.data_culto) >= hoje)
        .sort((a, b) => new Date(a.data_culto) - new Date(b.data_culto));
      const cultosAnteriores = setlists.filter(s => !s.data_culto || new Date(s.data_culto) < hoje);

      res.render('louvor/index', {
        nomeIgreja,
        proximosCultos,
        cultosAnteriores,
        totalMusicas: parseInt(statsMusicas.rows[0]?.total, 10) || 0,
        totalEquipe: parseInt(statsEquipe.rows[0]?.total, 10) || 0,
        totalSetlists: setlists.length,
        confirmacoesPendentes: parseInt(statsPendentes.rows[0]?.total, 10) || 0,
        msg: req.query.msg || null
      });
    } catch (err) {
      console.error('Erro ao carregar módulo Louvor:', err);
      res.status(500).send('Erro interno ao carregar módulo Louvor.');
    }
  });

  // =========================================================================
  // 2. REPERTÓRIO DE MÚSICAS & CIFRAS (CRUD + UPLOAD + DOWNLOAD)
  // =========================================================================
  router.get('/musicas', async (req, res) => {
    const adminId = getAdminId(req);
    if (!adminId) return res.redirect('/');

    try {
      const [nomeIgreja, musicasRes] = await Promise.all([
        getNomeIgreja(pgPool, adminId),
        pgPool.query(
          'SELECT * FROM public.musicas WHERE admin_id = $1 ORDER BY LOWER(titulo) ASC',
          [adminId]
        )
      ]);

      res.render('louvor/musicas', {
        nomeIgreja,
        musicas: musicasRes.rows,
        msg: req.query.msg || null,
        err: req.query.err || null
      });
    } catch (err) {
      console.error('Erro ao carregar repertório:', err);
      res.status(500).send('Erro ao carregar repertório.');
    }
  });

  router.post('/musicas', requireLider, (req, res, next) => {
    uploadCifra.single('arquivo_cifra')(req, res, (err) => {
      if (err) return res.redirect('/louvor/musicas?err=' + encodeURIComponent(err.message));
      next();
    });
  }, async (req, res) => {
    const adminId = getAdminId(req);
    const criadoPor = req.session.usuarioId || req.session.adminId || null;
    const { titulo, artista, tom, bpm, compasso, link_video, link_cifra, cifra_texto, observacoes } = req.body;

    if (!titulo || !titulo.trim()) {
      return res.redirect('/louvor/musicas?err=' + encodeURIComponent('O título da música é obrigatório.'));
    }

    const arquivoCifra = req.file ? `/uploads/cifras/${req.file.filename}` : null;
    const arquivoCifraNome = req.file ? req.file.originalname : null;
    if (req.file && arquivoCifra) {
      await uploadsHelper.salvarArquivoDiscoNoBanco(pgPool, req.file.path, arquivoCifra, req.file.mimetype).catch(() => {});
    }
    const bpmNum = bpm && !isNaN(parseInt(bpm, 10)) ? parseInt(bpm, 10) : null;

    try {
      await pgPool.query(
        `INSERT INTO public.musicas
          (admin_id, igreja_id, criado_por, titulo, artista, tom, bpm, compasso, link_video, link_cifra, arquivo_cifra, arquivo_cifra_nome, cifra_texto, observacoes)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
        [
          adminId,
          adminId,
          criadoPor,
          titulo.trim(),
          (artista || '').trim() || null,
          (tom || '').trim() || null,
          bpmNum,
          (compasso || '4/4').trim(),
          (link_video || '').trim() || null,
          (link_cifra || '').trim() || null,
          arquivoCifra,
          arquivoCifraNome,
          (cifra_texto || '').trim() || null,
          (observacoes || '').trim() || null
        ]
      );
      res.redirect('/louvor/musicas?msg=' + encodeURIComponent('Música adicionada ao repertório!'));
    } catch (err) {
      console.error('Erro ao cadastrar música:', err);
      res.redirect('/louvor/musicas?err=' + encodeURIComponent('Erro ao cadastrar música.'));
    }
  });

  router.post('/musicas/:id/editar', requireLider, (req, res, next) => {
    uploadCifra.single('arquivo_cifra')(req, res, (err) => {
      if (err) return res.redirect('/louvor/musicas?err=' + encodeURIComponent(err.message));
      next();
    });
  }, async (req, res) => {
    const adminId = getAdminId(req);
    const { id } = req.params;
    const { titulo, artista, tom, bpm, compasso, link_video, link_cifra, cifra_texto, observacoes, remover_arquivo } = req.body;
    const bpmNum = bpm && !isNaN(parseInt(bpm, 10)) ? parseInt(bpm, 10) : null;

    try {
      const atual = await pgPool.query('SELECT * FROM public.musicas WHERE id = $1 AND admin_id = $2', [id, adminId]);
      if (atual.rows.length === 0) return res.status(404).send('Música não encontrada.');

      let arquivoCifra = atual.rows[0].arquivo_cifra;
      let arquivoCifraNome = atual.rows[0].arquivo_cifra_nome;

      if (remover_arquivo === '1') {
        arquivoCifra = null;
        arquivoCifraNome = null;
      }
      if (req.file) {
        arquivoCifra = `/uploads/cifras/${req.file.filename}`;
        arquivoCifraNome = req.file.originalname;
        await uploadsHelper.salvarArquivoDiscoNoBanco(pgPool, req.file.path, arquivoCifra, req.file.mimetype).catch(() => {});
      }

      await pgPool.query(
        `UPDATE public.musicas
         SET titulo = $1, artista = $2, tom = $3, bpm = $4, compasso = $5,
             link_video = $6, link_cifra = $7, arquivo_cifra = $8, arquivo_cifra_nome = $9,
             cifra_texto = $10, observacoes = $11, atualizado_em = CURRENT_TIMESTAMP
         WHERE id = $12 AND admin_id = $13`,
        [
          (titulo || '').trim(),
          (artista || '').trim() || null,
          (tom || '').trim() || null,
          bpmNum,
          (compasso || '4/4').trim(),
          (link_video || '').trim() || null,
          (link_cifra || '').trim() || null,
          arquivoCifra,
          arquivoCifraNome,
          (cifra_texto || '').trim() || null,
          (observacoes || '').trim() || null,
          id,
          adminId
        ]
      );

      res.redirect('/louvor/musicas?msg=' + encodeURIComponent('Música atualizada com sucesso!'));
    } catch (err) {
      console.error('Erro ao atualizar música:', err);
      res.redirect('/louvor/musicas?err=' + encodeURIComponent('Erro ao atualizar música.'));
    }
  });

  router.post('/musicas/:id/excluir', requireLider, async (req, res) => {
    const adminId = getAdminId(req);
    try {
      await pgPool.query('DELETE FROM public.musicas WHERE id = $1 AND admin_id = $2', [req.params.id, adminId]);
      res.redirect('/louvor/musicas?msg=' + encodeURIComponent('Música removida do repertório.'));
    } catch (err) {
      console.error('Erro ao excluir música:', err);
      res.redirect('/louvor/musicas?err=' + encodeURIComponent('Erro ao excluir música.'));
    }
  });

  // Visualizador interativo de cifra (com transpositor e metrônomo)
  router.get('/musicas/:id', async (req, res) => {
    const adminId = getAdminId(req);
    try {
      const [nomeIgreja, musicaRes] = await Promise.all([
        getNomeIgreja(pgPool, adminId),
        pgPool.query('SELECT * FROM public.musicas WHERE id = $1 AND admin_id = $2', [req.params.id, adminId])
      ]);
      if (musicaRes.rows.length === 0) return res.status(404).send('Música não encontrada.');

      res.render('louvor/musica_ver', {
        nomeIgreja,
        musica: musicaRes.rows[0],
        tomInicial: req.query.tom || musicaRes.rows[0].tom || ''
      });
    } catch (err) {
      console.error('Erro ao abrir música:', err);
      res.status(500).send('Erro ao abrir música.');
    }
  });

  // Download da Cifra (arquivo anexado OU PDF gerado na hora com transposição!)
  router.get('/musicas/:id/baixar', async (req, res) => {
    const adminId = getAdminId(req);
    const formato = req.query.formato || '';
    const semitons = parseInt(req.query.semitons, 10) || 0;
    const tomCustom = req.query.tom || '';

    try {
      const musicaRes = await pgPool.query(
        'SELECT * FROM public.musicas WHERE id = $1 AND admin_id = $2',
        [req.params.id, adminId]
      );
      if (musicaRes.rows.length === 0) return res.status(404).send('Música não encontrada.');
      const m = musicaRes.rows[0];

      // 1) Se há arquivo anexado e não foi solicitado explicitamente PDF do texto
      if (m.arquivo_cifra && formato !== 'pdf' && semitons === 0) {
        const loaded = await uploadsHelper.obterBufferUpload(pgPool, m.arquivo_cifra).catch(() => null);
        if (loaded && loaded.buffer) {
          const nomeDownload = (m.arquivo_cifra_nome || path.basename(m.arquivo_cifra)).replace(/["\r\n]/g, '');
          res.setHeader('Content-Type', loaded.mimeType || 'application/octet-stream');
          res.setHeader('Content-Disposition', `attachment; filename="${nomeDownload}"`);
          return res.send(loaded.buffer);
        }
      }

      // 2) Se há cifra em texto (ou PDF solicitado), gera PDF profissional com PDFKit
      const safeFile = (m.titulo || 'cifra').replace(/[^a-zA-Z0-9_-]/g, '_');
      const tomFinal = tomCustom || (m.tom && semitons ? transposeChordLine(m.tom, semitons) : m.tom) || 'Não definido';
      const corpoCifra = m.cifra_texto
        ? transposeText(m.cifra_texto, semitons)
        : 'Nenhuma cifra em texto cadastrada para esta música.\n' +
          (m.link_cifra ? `Link externo da cifra: ${m.link_cifra}\n` : '') +
          (m.link_video ? `Vídeo de referência: ${m.link_video}\n` : '');

      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `attachment; filename="cifra-${safeFile}.pdf"`);

      const doc = new PDFDocument({ margin: 48, size: 'A4' });
      doc.pipe(res);

      doc.font('Helvetica-Bold').fontSize(20).fillColor('#0f172a').text(m.titulo);
      if (m.artista) {
        doc.font('Helvetica').fontSize(12).fillColor('#475569').text(m.artista);
      }

      doc.moveDown(0.5);
      const meta = [`Tom: ${tomFinal}`];
      if (m.bpm) meta.push(`BPM: ${m.bpm}`);
      if (m.compasso) meta.push(`Compasso: ${m.compasso}`);
      doc.font('Helvetica-Bold').fontSize(10).fillColor('#2563eb').text(meta.join('   ·   '));

      if (m.observacoes) {
        doc.moveDown(0.4);
        doc.font('Helvetica-Oblique').fontSize(9.5).fillColor('#334155').text(`Obs.: ${m.observacoes}`);
      }

      doc.moveDown(0.7);
      doc.moveTo(48, doc.y).lineTo(547, doc.y).strokeColor('#cbd5e1').stroke();
      doc.moveDown(0.8);

      doc.font('Courier').fontSize(10.5).fillColor('#0f172a').text(corpoCifra, {
        lineGap: 3
      });

      doc.end();
    } catch (err) {
      console.error('Erro ao baixar cifra:', err);
      res.status(500).send('Erro ao gerar download da cifra.');
    }
  });

  // =========================================================================
  // 3. EQUIPE DE LOUVOR (MINISTROS, VOCAIS E INSTRUMENTISTAS)
  // =========================================================================
  router.get('/equipe', async (req, res) => {
    const adminId = getAdminId(req);
    if (!adminId) return res.redirect('/');

    try {
      const [nomeIgreja, equipeRes, membrosRes] = await Promise.all([
        getNomeIgreja(pgPool, adminId),
        pgPool.query(
          'SELECT * FROM public.equipe_louvor WHERE admin_id = $1 ORDER BY ativo DESC, LOWER(nome) ASC',
          [adminId]
        ),
        pgPool.query(
          `SELECT m.id, m.nome, m.telefone, m.email, min.nome AS ministerio_nome
           FROM public.membros m
           LEFT JOIN public.ministerios min ON min.id = m.ministerio_id
           WHERE m.admin_id = $1
           ORDER BY CASE WHEN LOWER(COALESCE(min.nome, '')) LIKE '%louvor%' THEN 0 ELSE 1 END, LOWER(m.nome) ASC`,
          [adminId]
        )
      ]);

      res.render('louvor/equipe', {
        nomeIgreja,
        equipe: equipeRes.rows,
        membrosIgreja: membrosRes.rows,
        msg: req.query.msg || null,
        err: req.query.err || null
      });
    } catch (err) {
      console.error('Erro ao carregar equipe de louvor:', err);
      res.status(500).send('Erro ao carregar equipe de louvor.');
    }
  });

  router.post('/equipe', requireLider, async (req, res) => {
    const adminId = getAdminId(req);
    const { membro_id, funcao } = req.body;
    const membroIdNum = parseInt(membro_id, 10);

    if (!Number.isFinite(membroIdNum)) {
      return res.redirect('/louvor/equipe?err=' + encodeURIComponent('Selecione um membro cadastrado da igreja para adicionar à equipe de louvor.'));
    }

    try {
      const mRes = await pgPool.query(
        'SELECT id, nome, telefone, email FROM public.membros WHERE id = $1 AND admin_id = $2',
        [membroIdNum, adminId]
      );
      if (mRes.rows.length === 0) {
        return res.redirect('/louvor/equipe?err=' + encodeURIComponent('Membro não encontrado na base da igreja. Cadastre-o primeiro em Membros.'));
      }

      const membro = mRes.rows[0];
      const jaExiste = await pgPool.query(
        'SELECT id FROM public.equipe_louvor WHERE admin_id = $1 AND membro_id = $2',
        [adminId, membro.id]
      );
      if (jaExiste.rows.length > 0) {
        return res.redirect('/louvor/equipe?err=' + encodeURIComponent(`${membro.nome} já está cadastrado(a) na equipe de louvor.`));
      }

      await pgPool.query(
        `INSERT INTO public.equipe_louvor (admin_id, membro_id, nome, funcao, telefone, email)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [
          adminId,
          membro.id,
          membro.nome,
          (funcao || 'Vocal').trim(),
          membro.telefone || null,
          membro.email || null
        ]
      );

      // Vincula também ao ministério "Louvor" em membro_ministerios se existir na igreja
      const minLouvor = await pgPool.query(
        "SELECT id FROM public.ministerios WHERE admin_id = $1 AND LOWER(nome) LIKE '%louvor%' LIMIT 1",
        [adminId]
      );
      if (minLouvor.rows.length > 0) {
        await pgPool.query(
          'INSERT INTO public.membro_ministerios (membro_id, ministerio_id) VALUES ($1, $2) ON CONFLICT DO NOTHING',
          [membro.id, minLouvor.rows[0].id]
        );
      }

      res.redirect('/louvor/equipe?msg=' + encodeURIComponent(`${membro.nome} adicionado(a) à equipe de louvor!`));
    } catch (err) {
      console.error('Erro ao adicionar integrante:', err);
      res.redirect('/louvor/equipe?err=' + encodeURIComponent('Erro ao adicionar integrante.'));
    }
  });

  router.post('/equipe/:id/editar', requireLider, async (req, res) => {
    const adminId = getAdminId(req);
    const { funcao, ativo } = req.body;

    try {
      await pgPool.query(
        `UPDATE public.equipe_louvor
         SET funcao = $1, ativo = $2
         WHERE id = $3 AND admin_id = $4`,
        [
          (funcao || 'Vocal').trim(),
          ativo !== 'false',
          req.params.id,
          adminId
        ]
      );
      res.redirect('/louvor/equipe?msg=' + encodeURIComponent('Função/status do integrante atualizado!'));
    } catch (err) {
      console.error('Erro ao atualizar integrante:', err);
      res.redirect('/louvor/equipe?err=' + encodeURIComponent('Erro ao atualizar integrante.'));
    }
  });

  router.post('/equipe/:id/excluir', requireLider, async (req, res) => {
    const adminId = getAdminId(req);
    try {
      await pgPool.query('DELETE FROM public.equipe_louvor WHERE id = $1 AND admin_id = $2', [req.params.id, adminId]);
      res.redirect('/louvor/equipe?msg=' + encodeURIComponent('Integrante removido da equipe.'));
    } catch (err) {
      console.error('Erro ao excluir integrante:', err);
      res.redirect('/louvor/equipe?err=' + encodeURIComponent('Erro ao excluir integrante.'));
    }
  });

  // =========================================================================
  // 4. SETLISTS, ORDEM DE EXECUÇÃO E ESCALAS
  // =========================================================================
  router.get('/setlist/novo', requireLider, async (req, res) => {
    const adminId = getAdminId(req);
    try {
      const nomeIgreja = await getNomeIgreja(pgPool, adminId);
      res.render('louvor/setlist_novo', { nomeIgreja });
    } catch (err) {
      console.error('Erro ao abrir novo setlist:', err);
      res.status(500).send('Erro ao carregar formulário.');
    }
  });

  router.post('/setlist/novo', requireLider, async (req, res) => {
    const adminId = getAdminId(req);
    const criadoPor = req.session.usuarioId || req.session.adminId || null;
    const { titulo_culto, data_culto, horario_culto, data_ensaio, tema_pregacao, observacoes } = req.body;

    if (!data_culto) return res.status(400).send('Data do culto é obrigatória.');

    try {
      const result = await pgPool.query(
        `INSERT INTO public.setlists
          (admin_id, igreja_id, criado_por, titulo_culto, data_culto, horario_culto, data_ensaio, tema_pregacao, observacoes)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
         RETURNING id`,
        [
          adminId,
          adminId,
          criadoPor,
          (titulo_culto || 'Culto').trim(),
          data_culto,
          (horario_culto || '').trim() || null,
          data_ensaio ? data_ensaio : null,
          (tema_pregacao || '').trim() || null,
          (observacoes || '').trim() || null
        ]
      );
      res.redirect(`/louvor/setlist/${result.rows[0].id}/editar?msg=` + encodeURIComponent('Culto criado! Agora monte o setlist e a escala.'));
    } catch (err) {
      console.error('Erro ao criar setlist:', err);
      res.status(500).send('Erro ao criar setlist.');
    }
  });

  async function carregarSetlistCompleto(adminId, setlistId) {
    const setlistRes = await pgPool.query(
      'SELECT * FROM public.setlists WHERE id = $1 AND admin_id = $2',
      [setlistId, adminId]
    );
    if (setlistRes.rows.length === 0) return null;

    const [musicasSetlistRes, escalaRes] = await Promise.all([
      pgPool.query(
        `SELECT sm.*, m.titulo, m.artista, m.tom AS tom_padrao, m.bpm, m.compasso,
                m.link_video, m.link_cifra, m.arquivo_cifra, m.arquivo_cifra_nome,
                (m.cifra_texto IS NOT NULL AND length(trim(m.cifra_texto)) > 0) AS tem_cifra_texto
         FROM public.setlist_musicas sm
         JOIN public.musicas m ON m.id = sm.musica_id
         WHERE sm.setlist_id = $1
         ORDER BY
           CASE sm.momento
             WHEN 'adoracao' THEN 1
             WHEN 'ofertas' THEN 2
             WHEN 'ministracao_final' THEN 3
             ELSE 4
           END,
           COALESCE(sm.ordem, 999) ASC,
           sm.id ASC`,
        [setlistId]
      ),
      pgPool.query(
        `SELECT se.*, e.nome, e.telefone, e.email, e.funcao AS funcao_padrao
         FROM public.setlist_escala se
         JOIN public.equipe_louvor e ON e.id = se.equipe_id
         WHERE se.setlist_id = $1
         ORDER BY
           CASE WHEN LOWER(se.funcao_culto) LIKE '%ministro%' THEN 0
                WHEN LOWER(se.funcao_culto) LIKE '%vocal%' THEN 1
                ELSE 2 END,
           LOWER(e.nome) ASC`,
        [setlistId]
      )
    ]);

    const musicasPorMomento = {
      adoracao: [],
      ofertas: [],
      ministracao_final: []
    };
    for (const item of musicasSetlistRes.rows) {
      const bucket = musicasPorMomento[item.momento] || musicasPorMomento.adoracao;
      bucket.push(item);
    }

    return {
      setlist: setlistRes.rows[0],
      musicasSetlist: musicasSetlistRes.rows,
      musicasPorMomento,
      escala: escalaRes.rows
    };
  }

  // Visualização do Culto (Visão do Membro & Compartilhamento)
  router.get('/setlist/:id', async (req, res) => {
    const adminId = getAdminId(req);
    try {
      const [nomeIgreja, dados] = await Promise.all([
        getNomeIgreja(pgPool, adminId),
        carregarSetlistCompleto(adminId, req.params.id)
      ]);
      if (!dados) return res.status(404).send('Setlist não encontrada.');

      res.render('louvor/setlist_ver', {
        nomeIgreja,
        ...dados,
        msg: req.query.msg || null
      });
    } catch (err) {
      console.error('Erro ao visualizar setlist:', err);
      res.status(500).send('Erro ao visualizar setlist.');
    }
  });

  // Editor completo de Setlist & Escala (Líder)
  router.get('/setlist/:id/editar', requireLider, async (req, res) => {
    const adminId = getAdminId(req);
    try {
      const [nomeIgreja, dados, musicasRes, equipeRes] = await Promise.all([
        getNomeIgreja(pgPool, adminId),
        carregarSetlistCompleto(adminId, req.params.id),
        pgPool.query('SELECT id, titulo, artista, tom, bpm FROM public.musicas WHERE admin_id = $1 ORDER BY LOWER(titulo) ASC', [adminId]),
        pgPool.query('SELECT id, nome, funcao FROM public.equipe_louvor WHERE admin_id = $1 AND ativo = true ORDER BY LOWER(nome) ASC', [adminId])
      ]);
      if (!dados) return res.status(404).send('Setlist não encontrada.');

      res.render('louvor/setlist_editar', {
        nomeIgreja,
        ...dados,
        repertorio: musicasRes.rows,
        equipe: equipeRes.rows,
        msg: req.query.msg || null
      });
    } catch (err) {
      console.error('Erro ao abrir editor de setlist:', err);
      res.status(500).send('Erro ao carregar editor de setlist.');
    }
  });

  router.post('/setlist/:id/editar', requireLider, async (req, res) => {
    const adminId = getAdminId(req);
    const { titulo_culto, data_culto, horario_culto, data_ensaio, tema_pregacao, observacoes } = req.body;
    try {
      await pgPool.query(
        `UPDATE public.setlists
         SET titulo_culto = $1, data_culto = $2, horario_culto = $3,
             data_ensaio = $4, tema_pregacao = $5, observacoes = $6
         WHERE id = $7 AND admin_id = $8`,
        [
          (titulo_culto || 'Culto').trim(),
          data_culto,
          (horario_culto || '').trim() || null,
          data_ensaio ? data_ensaio : null,
          (tema_pregacao || '').trim() || null,
          (observacoes || '').trim() || null,
          req.params.id,
          adminId
        ]
      );
      res.redirect(`/louvor/setlist/${req.params.id}/editar?msg=` + encodeURIComponent('Informações do culto atualizadas!'));
    } catch (err) {
      console.error('Erro ao atualizar setlist:', err);
      res.status(500).send('Erro ao atualizar setlist.');
    }
  });

  router.post('/setlist/:id/excluir', requireLider, async (req, res) => {
    const adminId = getAdminId(req);
    try {
      await pgPool.query('DELETE FROM public.setlists WHERE id = $1 AND admin_id = $2', [req.params.id, adminId]);
      res.redirect('/louvor?msg=' + encodeURIComponent('Culto/setlist excluído.'));
    } catch (err) {
      console.error('Erro ao excluir setlist:', err);
      res.status(500).send('Erro ao excluir setlist.');
    }
  });

  // Adicionar música a um momento do setlist
  router.post('/setlist/:id/musicas', requireLider, async (req, res) => {
    const adminId = getAdminId(req);
    const setlistId = req.params.id;
    const { musica_id, momento, tom_culto, ministro_musica, notas_execucao } = req.body;
    const momentoValido = ['adoracao', 'ofertas', 'ministracao_final'].includes(momento) ? momento : 'adoracao';

    try {
      const check = await pgPool.query('SELECT id FROM public.setlists WHERE id = $1 AND admin_id = $2', [setlistId, adminId]);
      if (check.rows.length === 0) return res.status(404).send('Setlist não encontrada.');

      const maxRes = await pgPool.query(
        'SELECT COALESCE(MAX(ordem), 0) AS max_ordem FROM public.setlist_musicas WHERE setlist_id = $1 AND momento = $2',
        [setlistId, momentoValido]
      );
      const proximaOrdem = (parseInt(maxRes.rows[0]?.max_ordem, 10) || 0) + 1;

      await pgPool.query(
        `INSERT INTO public.setlist_musicas (setlist_id, musica_id, momento, ordem, tom_culto, ministro_musica, notas_execucao)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [
          setlistId,
          parseInt(musica_id, 10),
          momentoValido,
          proximaOrdem,
          (tom_culto || '').trim() || null,
          (ministro_musica || '').trim() || null,
          (notas_execucao || '').trim() || null
        ]
      );

      res.redirect(`/louvor/setlist/${setlistId}/editar?msg=` + encodeURIComponent('Canção adicionada ao setlist!'));
    } catch (err) {
      console.error('Erro ao adicionar música ao setlist:', err);
      res.status(500).send('Erro ao adicionar música ao setlist.');
    }
  });

  // Mover ordem da música dentro do momento (up / down)
  router.post('/setlist/:id/musicas/:itemId/mover', requireLider, async (req, res) => {
    const adminId = getAdminId(req);
    const { id: setlistId, itemId } = req.params;
    const direcao = req.body.direcao === 'down' ? 'down' : 'up';

    try {
      const check = await pgPool.query('SELECT id FROM public.setlists WHERE id = $1 AND admin_id = $2', [setlistId, adminId]);
      if (check.rows.length === 0) return res.status(404).send('Setlist não encontrada.');

      const itemRes = await pgPool.query(
        'SELECT * FROM public.setlist_musicas WHERE id = $1 AND setlist_id = $2',
        [itemId, setlistId]
      );
      if (itemRes.rows.length === 0) return res.redirect(`/louvor/setlist/${setlistId}/editar`);

      const current = itemRes.rows[0];
      const siblingsRes = await pgPool.query(
        'SELECT id, ordem FROM public.setlist_musicas WHERE setlist_id = $1 AND momento = $2 ORDER BY COALESCE(ordem, 999) ASC, id ASC',
        [setlistId, current.momento]
      );
      const list = siblingsRes.rows;
      const idx = list.findIndex(r => String(r.id) === String(itemId));
      const targetIdx = direcao === 'up' ? idx - 1 : idx + 1;

      if (idx !== -1 && targetIdx >= 0 && targetIdx < list.length) {
        const tmp = list[idx];
        list[idx] = list[targetIdx];
        list[targetIdx] = tmp;

        for (let i = 0; i < list.length; i++) {
          await pgPool.query('UPDATE public.setlist_musicas SET ordem = $1 WHERE id = $2', [i + 1, list[i].id]);
        }
      }

      res.redirect(`/louvor/setlist/${setlistId}/editar`);
    } catch (err) {
      console.error('Erro ao reordenar música:', err);
      res.status(500).send('Erro ao reordenar música.');
    }
  });

  // Remover música do setlist
  router.post('/setlist/:id/musicas/:itemId/remover', requireLider, async (req, res) => {
    const adminId = getAdminId(req);
    const { id: setlistId, itemId } = req.params;
    try {
      await pgPool.query(
        `DELETE FROM public.setlist_musicas sm
         USING public.setlists s
         WHERE sm.setlist_id = s.id AND sm.id = $1 AND s.id = $2 AND s.admin_id = $3`,
        [itemId, setlistId, adminId]
      );
      res.redirect(`/louvor/setlist/${setlistId}/editar?msg=` + encodeURIComponent('Canção removida da ordem.'));
    } catch (err) {
      console.error('Erro ao remover música:', err);
      res.status(500).send('Erro ao remover música.');
    }
  });

  // Escalar integrante no culto
  router.post('/setlist/:id/escala', requireLider, async (req, res) => {
    const adminId = getAdminId(req);
    const setlistId = req.params.id;
    const { equipe_id, funcao_culto, observacao } = req.body;

    try {
      const check = await pgPool.query('SELECT id FROM public.setlists WHERE id = $1 AND admin_id = $2', [setlistId, adminId]);
      if (check.rows.length === 0) return res.status(404).send('Setlist não encontrada.');

      let funcaoFinal = (funcao_culto || '').trim();
      if (!funcaoFinal) {
        const eq = await pgPool.query('SELECT funcao FROM public.equipe_louvor WHERE id = $1', [equipe_id]);
        funcaoFinal = eq.rows[0]?.funcao || 'Vocal';
      }

      await pgPool.query(
        `INSERT INTO public.setlist_escala (setlist_id, equipe_id, funcao_culto, observacao)
         VALUES ($1, $2, $3, $4)`,
        [setlistId, parseInt(equipe_id, 10), funcaoFinal, (observacao || '').trim() || null]
      );

      res.redirect(`/louvor/setlist/${setlistId}/editar?msg=` + encodeURIComponent('Integrante escalado!'));
    } catch (err) {
      console.error('Erro ao escalar integrante:', err);
      res.status(500).send('Erro ao escalar integrante.');
    }
  });

  router.post('/setlist/:id/escala/:escalaId/remover', requireLider, async (req, res) => {
    const adminId = getAdminId(req);
    const { id: setlistId, escalaId } = req.params;
    try {
      await pgPool.query(
        `DELETE FROM public.setlist_escala se
         USING public.setlists s
         WHERE se.setlist_id = s.id AND se.id = $1 AND s.id = $2 AND s.admin_id = $3`,
        [escalaId, setlistId, adminId]
      );
      res.redirect(`/louvor/setlist/${setlistId}/editar?msg=` + encodeURIComponent('Integrante removido da escala.'));
    } catch (err) {
      console.error('Erro ao remover da escala:', err);
      res.status(500).send('Erro ao remover da escala.');
    }
  });

  // Confirmação de presença na escala (qualquer membro autenticado da equipe!)
  router.post('/escala/:escalaId/status', async (req, res) => {
    const adminId = getAdminId(req);
    const { status, redirectTo } = req.body;
    const statusValido = ['pendente', 'confirmado', 'indisponivel'].includes(status) ? status : 'pendente';

    try {
      const updated = await pgPool.query(
        `UPDATE public.setlist_escala se
         SET status = $1
         FROM public.setlists s
         WHERE se.setlist_id = s.id AND se.id = $2 AND s.admin_id = $3
         RETURNING se.setlist_id`,
        [statusValido, req.params.escalaId, adminId]
      );
      const setlistId = updated.rows[0]?.setlist_id;
      const destino = redirectTo && redirectTo.startsWith('/louvor')
        ? redirectTo
        : (setlistId ? `/louvor/setlist/${setlistId}` : '/louvor');
      res.redirect(destino);
    } catch (err) {
      console.error('Erro ao atualizar status da escala:', err);
      res.status(500).send('Erro ao atualizar confirmação.');
    }
  });

  // =========================================================================
  // 5. FOLHA DE CULTO / ROTEIRO DE LOUVOR EM PDF
  // =========================================================================
  router.get('/setlist/:id/pdf', async (req, res) => {
    const adminId = getAdminId(req);
    try {
      const [nomeIgreja, dados] = await Promise.all([
        getNomeIgreja(pgPool, adminId),
        carregarSetlistCompleto(adminId, req.params.id)
      ]);
      if (!dados) return res.status(404).send('Setlist não encontrada.');

      const { setlist, musicasPorMomento, escala } = dados;
      const dataFmt = setlist.data_culto
        ? new Date(setlist.data_culto).toLocaleDateString('pt-BR', { timeZone: 'UTC' })
        : '';

      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `attachment; filename="setlist-${setlist.id}.pdf"`);

      const doc = new PDFDocument({ margin: 45, size: 'A4' });
      doc.pipe(res);

      doc.font('Helvetica-Bold').fontSize(11).fillColor('#2563eb').text(nomeIgreja.toUpperCase());
      doc.font('Helvetica-Bold').fontSize(20).fillColor('#0f172a').text(setlist.titulo_culto || 'Culto');
      doc.font('Helvetica').fontSize(11).fillColor('#475569').text(
        `Data: ${dataFmt}${setlist.horario_culto ? ' · Horário: ' + setlist.horario_culto : ''}`
      );

      if (setlist.data_ensaio) {
        const ensaioFmt = new Date(setlist.data_ensaio).toLocaleString('pt-BR');
        doc.text(`Ensaio: ${ensaioFmt}`);
      }
      if (setlist.tema_pregacao) {
        doc.moveDown(0.3).font('Helvetica-Bold').fillColor('#334155').text(`Tema: ${setlist.tema_pregacao}`);
      }

      doc.moveDown(0.8);
      doc.moveTo(45, doc.y).lineTo(550, doc.y).strokeColor('#cbd5e1').stroke();
      doc.moveDown(0.8);

      // Escala
      doc.font('Helvetica-Bold').fontSize(13).fillColor('#0f172a').text('EQUIPE ESCALADA');
      doc.moveDown(0.3);
      if (escala.length === 0) {
        doc.font('Helvetica').fontSize(10).fillColor('#64748b').text('Nenhum integrante escalado.');
      } else {
        escala.forEach(e => {
          const st = e.status === 'confirmado' ? '[Confirmado]' : (e.status === 'indisponivel' ? '[Indisponível]' : '[Pendente]');
          doc.font('Helvetica-Bold').fontSize(10.5).fillColor('#1e293b').text(`• ${e.funcao_culto}: `, { continued: true });
          doc.font('Helvetica').fillColor('#334155').text(`${e.nome} ${st}`);
        });
      }

      doc.moveDown(1);

      // Ordem de Execução
      doc.font('Helvetica-Bold').fontSize(13).fillColor('#0f172a').text('ORDEM DE EXECUÇÃO');
      doc.moveDown(0.4);

      let numeroGeral = 1;
      for (const mom of MOMENTOS) {
        const itens = musicasPorMomento[mom.key] || [];
        doc.font('Helvetica-Bold').fontSize(11).fillColor('#2563eb').text(mom.label.toUpperCase());
        doc.moveDown(0.2);

        if (itens.length === 0) {
          doc.font('Helvetica-Oblique').fontSize(9.5).fillColor('#94a3b8').text('Nenhuma canção definida neste momento.');
        } else {
          itens.forEach(item => {
            const tom = item.tom_culto || item.tom_padrao || '-';
            const extras = [`Tom: ${tom}`];
            if (item.bpm) extras.push(`${item.bpm} BPM`);
            if (item.ministro_musica) extras.push(`Ministro: ${item.ministro_musica}`);

            doc.font('Helvetica-Bold').fontSize(10.5).fillColor('#0f172a')
              .text(`${numeroGeral}. ${item.titulo}${item.artista ? ' — ' + item.artista : ''}`);
            doc.font('Helvetica').fontSize(9.5).fillColor('#475569')
              .text(`   ${extras.join('  ·  ')}`);
            if (item.notas_execucao) {
              doc.font('Helvetica-Oblique').fontSize(9).fillColor('#64748b').text(`   Notas: ${item.notas_execucao}`);
            }
            doc.moveDown(0.25);
            numeroGeral++;
          });
        }
        doc.moveDown(0.5);
      }

      if (setlist.observacoes) {
        doc.moveDown(0.4);
        doc.font('Helvetica-Bold').fontSize(11).fillColor('#0f172a').text('OBSERVAÇÕES GERAIS');
        doc.font('Helvetica').fontSize(10).fillColor('#334155').text(setlist.observacoes);
      }

      doc.end();
    } catch (err) {
      console.error('Erro ao gerar PDF do setlist:', err);
      res.status(500).send('Erro ao gerar PDF do setlist.');
    }
  });

  return router;
};
