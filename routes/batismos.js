const express = require('express');
const path = require('path');
const fs = require('fs');
const multer = require('multer');
const PDFDocument = require('pdfkit');
const mailer = require('../utils/mailer');
const { escapeHtml } = require('../utils/security');
const uploadsHelper = require('../utils/uploads');

const router = express.Router();

const certDir = path.join(__dirname, '..', 'public', 'uploads', 'certificados');
fs.mkdirSync(certDir, { recursive: true });

const certStorage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, certDir),
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname || '').toLowerCase();
    cb(null, `modelo-batismo-${Date.now()}${ext}`);
  }
});

const uploadModelo = multer({
  storage: certStorage,
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const allowed = ['.png', '.jpg', '.jpeg'];
    const ext = path.extname(file.originalname || '').toLowerCase();
    if (allowed.includes(ext)) return cb(null, true);
    cb(new Error('Envie uma imagem PNG ou JPG/JPEG para o modelo de certificado (recomendado A4 paisagem).'));
  }
});

const TEXTO_PADRAO =
  'Em obediência à Palavra de Deus, desceu às águas do batismo em nome do Pai, do Filho e do Espírito Santo no dia {data}, em {local}, testemunhando publicamente sua fé em Jesus Cristo como Senhor e Salvador.';

const VERSICULO_PADRAO =
  '“Portanto, vão e façam discípulos de todas as nações, batizando-os em nome do Pai e do Filho e do Espírito Santo.” — Mateus 28:19';

function getAdminId(req) {
  return req.session.adminId || (req.session.usuario && req.session.usuario.admin_id) || null;
}

function requireAuth(req, res, next) {
  if (req.session.adminId || req.session.usuarioId) return next();
  return res.redirect('/login_usuario');
}

function formatarDataPorExtenso(dateVal) {
  if (!dateVal) return 'data a definir';
  const d = new Date(dateVal);
  if (isNaN(d.getTime())) return String(dateVal);
  return d.toLocaleDateString('pt-BR', {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC'
  });
}

function formatarTextoCertificado(template, dados) {
  const base = (template && template.trim()) ? template.trim() : TEXTO_PADRAO;
  return base
    .replace(/\{nome\}/gi, dados.nome)
    .replace(/\{data\}/gi, dados.dataExtenso)
    .replace(/\{igreja\}/gi, dados.nomeIgreja)
    .replace(/\{local\}/gi, dados.localBatismo)
    .replace(/\{pastor\}/gi, dados.pastor);
}

function montarContextoCertificado(batismo, igreja) {
  const nomeIgreja = (igreja && igreja.nome_igreja) || 'Sua Igreja';
  const cidadeUf = [igreja?.igreja_cidade, igreja?.igreja_estado].filter(Boolean).join(' - ');
  const localBatismo = batismo.local_batismo || cidadeUf || nomeIgreja;
  const pastor = batismo.pastor_oficiante || igreja?.igreja_pastor_titular || 'Pastor Titular';
  const dataExtenso = formatarDataPorExtenso(batismo.data_batismo);
  const textoFinal = formatarTextoCertificado(igreja?.certificado_texto, {
    nome: batismo.nome,
    dataExtenso,
    nomeIgreja,
    localBatismo,
    pastor
  });
  const versiculoFinal = (igreja?.certificado_versiculo && igreja.certificado_versiculo.trim())
    ? igreja.certificado_versiculo.trim()
    : VERSICULO_PADRAO;

  return {
    nome: batismo.nome,
    dataExtenso,
    nomeIgreja,
    cidadeUf,
    localBatismo,
    pastor,
    textoFinal,
    versiculoFinal,
    modeloUrl: igreja?.certificado_modelo_url || null,
    modeloNome: igreja?.certificado_modelo_nome || null,
    corTexto: igreja?.certificado_cor_texto || '#0f172a',
    ocultarCabecalho: Boolean(igreja?.certificado_ocultar_cabecalho),
    igrejaLogo: igreja?.igreja_logo || null
  };
}

function gerarCertificadoPdfBuffer(ctx) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({
      size: 'A4',
      layout: 'landscape',
      margin: 0
    });
    const chunks = [];
    doc.on('data', chunk => chunks.push(chunk));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    const W = doc.page.width;  // ~841.89
    const H = doc.page.height; // ~595.28
    const ink = ctx.corTexto || '#0f172a';
    let usouModeloProprio = false;

    // 1. Fundo: modelo próprio da igreja (disco ou banco) OU modelo padrão elegante
    if (ctx.modeloBuffer) {
      try {
        doc.image(ctx.modeloBuffer, 0, 0, { width: W, height: H });
        usouModeloProprio = true;
      } catch (e) {
        console.error('Erro ao aplicar imagem de fundo no PDF:', e.message);
      }
    } else if (ctx.modeloUrl) {
      const absBg = path.join(__dirname, '..', 'public', ctx.modeloUrl.replace(/^\/+/, ''));
      if (fs.existsSync(absBg)) {
        try {
          doc.image(absBg, 0, 0, { width: W, height: H });
          usouModeloProprio = true;
        } catch (e) {
          console.error('Erro ao aplicar imagem de fundo no PDF:', e.message);
        }
      }
    }

    if (!usouModeloProprio) {
      // Fundo off-white limpo
      doc.rect(0, 0, W, H).fill('#FAFBFD');

      // Moldura externa azul royal
      doc.lineWidth(3).strokeColor('#1E40AF').rect(26, 26, W - 52, H - 52).stroke();
      // Moldura interna fina índigo/dourado suave
      doc.lineWidth(1).strokeColor('#93C5FD').rect(36, 36, W - 72, H - 72).stroke();

      // Faixa sutil no topo
      doc.rect(36, 36, W - 72, 10).fill('#2563EB');

      // Detalhes geométricos nos 4 cantos internos
      const cornerColor = '#1D4ED8';
      doc.lineWidth(2).strokeColor(cornerColor);
      // Superior esquerdo
      doc.moveTo(48, 72).lineTo(48, 56).lineTo(64, 56).stroke();
      // Superior direito
      doc.moveTo(W - 64, 56).lineTo(W - 48, 56).lineTo(W - 48, 72).stroke();
      // Inferior esquerdo
      doc.moveTo(48, H - 72).lineTo(48, H - 56).lineTo(64, H - 56).stroke();
      // Inferior direito
      doc.moveTo(W - 64, H - 56).lineTo(W - 48, H - 56).lineTo(W - 48, H - 72).stroke();
    }

    const contentX = 95;
    const contentW = W - 190;

    // 2. Cabeçalho (pode ser ocultado se a arte própria já tiver título)
    if (!ctx.ocultarCabecalho) {
      // Logo da igreja se existir e for modelo padrão
      let topY = 74;
      if (!usouModeloProprio && ctx.igrejaLogo) {
        const absLogo = path.join(__dirname, '..', 'public', ctx.igrejaLogo.replace(/^\/+/, ''));
        if (fs.existsSync(absLogo)) {
          try {
            doc.image(absLogo, W / 2 - 22, 62, { fit: [44, 44], align: 'center', valign: 'center' });
            topY = 114;
          } catch (e) {}
        }
      }

      doc
        .font('Helvetica-Bold')
        .fontSize(11)
        .fillColor(usouModeloProprio ? ink : '#2563EB')
        .text(ctx.nomeIgreja.toUpperCase(), contentX, topY, {
          width: contentW,
          align: 'center',
          characterSpacing: 2
        });

      doc
        .font('Times-Bold')
        .fontSize(34)
        .fillColor(usouModeloProprio ? ink : '#0F172A')
        .text('Certificado de Batismo', contentX, topY + 22, {
          width: contentW,
          align: 'center'
        });

      // Linha decorativa sob o título
      if (!usouModeloProprio) {
        doc.lineWidth(1.5).strokeColor('#2563EB')
          .moveTo(W / 2 - 70, topY + 66)
          .lineTo(W / 2 + 70, topY + 66)
          .stroke();
      }
    }

    // 3. Corpo principal (posicionado harmonicamente no centro da folha)
    const bodyStartY = ctx.ocultarCabecalho ? 195 : 210;

    doc
      .font('Helvetica')
      .fontSize(12)
      .fillColor(usouModeloProprio ? ink : '#64748B')
      .text('Certificamos com alegria que', contentX, bodyStartY, {
        width: contentW,
        align: 'center'
      });

    doc
      .font('Times-BoldItalic')
      .fontSize(30)
      .fillColor(usouModeloProprio ? ink : '#1D4ED8')
      .text(ctx.nome, contentX, bodyStartY + 24, {
        width: contentW,
        align: 'center'
      });

    // Linha fina sob o nome
    doc
      .lineWidth(0.8)
      .strokeColor(usouModeloProprio ? ink : '#CBD5E1')
      .moveTo(W / 2 - 170, bodyStartY + 64)
      .lineTo(W / 2 + 170, bodyStartY + 64)
      .stroke();

    doc
      .font('Helvetica')
      .fontSize(12.5)
      .fillColor(usouModeloProprio ? ink : '#334155')
      .text(ctx.textoFinal, contentX + 20, bodyStartY + 80, {
        width: contentW - 40,
        align: 'center',
        lineGap: 5
      });

    // Versículo bíblico
    doc
      .font('Times-Italic')
      .fontSize(11)
      .fillColor(usouModeloProprio ? ink : '#475569')
      .text(ctx.versiculoFinal, contentX + 40, bodyStartY + 158, {
        width: contentW - 80,
        align: 'center',
        lineGap: 3
      });

    // 4. Rodapé com Assinatura e Local/Data
    const sigY = H - 115;

    // Esquerda: Local e Data
    doc.lineWidth(1).strokeColor(usouModeloProprio ? ink : '#94A3B8')
      .moveTo(120, sigY)
      .lineTo(340, sigY)
      .stroke();
    doc.font('Helvetica-Bold').fontSize(10.5).fillColor(usouModeloProprio ? ink : '#0F172A')
      .text(ctx.dataExtenso, 120, sigY + 8, { width: 220, align: 'center' });
    doc.font('Helvetica').fontSize(9).fillColor(usouModeloProprio ? ink : '#64748B')
      .text(ctx.cidadeUf || ctx.localBatismo, 120, sigY + 23, { width: 220, align: 'center' });

    // Direita: Assinatura do Pastor
    doc.lineWidth(1).strokeColor(usouModeloProprio ? ink : '#94A3B8')
      .moveTo(W - 340, sigY)
      .lineTo(W - 120, sigY)
      .stroke();
    doc.font('Helvetica-Bold').fontSize(10.5).fillColor(usouModeloProprio ? ink : '#0F172A')
      .text(ctx.pastor, W - 340, sigY + 8, { width: 220, align: 'center' });
    doc.font('Helvetica').fontSize(9).fillColor(usouModeloProprio ? ink : '#64748B')
      .text('Pastor / Ministro Oficiante', W - 340, sigY + 23, { width: 220, align: 'center' });

    doc.end();
  });
}

async function buscarIgrejaConfig(pgPool, adminId) {
  const res = await pgPool.query(
    `SELECT nome_igreja, igreja_pastor_titular, igreja_cidade, igreja_estado, igreja_logo,
            certificado_modelo_url, certificado_modelo_nome, certificado_versiculo,
            certificado_texto, certificado_cor_texto, certificado_ocultar_cabecalho
     FROM public.admins
     WHERE id = $1`,
    [adminId]
  );
  return res.rows[0] || {};
}

module.exports = function createBatismosRouter(pgPool) {
  router.use(requireAuth);

  // 1. Painel de Batismos + Gestão do Modelo de Certificado
  router.get('/', async (req, res) => {
    const adminId = getAdminId(req);
    if (!adminId) return res.redirect('/');

    try {
      const [batismosRes, igreja] = await Promise.all([
        pgPool.query(
          'SELECT * FROM public.batismos WHERE admin_id = $1 ORDER BY data_batismo DESC, id DESC',
          [adminId]
        ),
        buscarIgrejaConfig(pgPool, adminId)
      ]);

      res.render('batismos', {
        batismos: batismosRes.rows,
        igreja,
        textoPadrao: TEXTO_PADRAO,
        versiculoPadrao: VERSICULO_PADRAO,
        msg: req.query.msg || null,
        err: req.query.err || null
      });
    } catch (err) {
      console.error('Erro ao carregar batismos:', err);
      res.status(500).send('Erro ao carregar a página de batismos.');
    }
  });

  // 2. Cadastrar Batizando
  router.post('/', async (req, res) => {
    const adminId = getAdminId(req);
    const { nome, email, telefone, data_batismo, local_batismo, pastor_oficiante, status, observacoes } = req.body;

    if (!nome || !nome.trim() || !data_batismo) {
      return res.redirect('/batismos?err=' + encodeURIComponent('Nome e data do batismo são obrigatórios.'));
    }

    const statusValido = ['agendado', 'realizado', 'cancelado'].includes(status) ? status : 'agendado';

    try {
      await pgPool.query(
        `INSERT INTO public.batismos
          (admin_id, nome, email, telefone, data_batismo, local_batismo, pastor_oficiante, status, observacoes)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [
          adminId,
          nome.trim(),
          (email || '').trim() || null,
          (telefone || '').trim() || null,
          data_batismo,
          (local_batismo || '').trim() || null,
          (pastor_oficiante || '').trim() || null,
          statusValido,
          (observacoes || '').trim() || null
        ]
      );

      res.redirect('/batismos?msg=' + encodeURIComponent('Batizando cadastrado com sucesso!'));
    } catch (err) {
      console.error('Erro ao salvar batismo:', err);
      res.redirect('/batismos?err=' + encodeURIComponent('Erro ao salvar batizando.'));
    }
  });

  // 3. Editar Batizando
  router.post('/:id/editar', async (req, res) => {
    const adminId = getAdminId(req);
    const { nome, email, telefone, data_batismo, local_batismo, pastor_oficiante, status, observacoes } = req.body;
    const statusValido = ['agendado', 'realizado', 'cancelado'].includes(status) ? status : 'agendado';

    try {
      await pgPool.query(
        `UPDATE public.batismos
         SET nome = $1, email = $2, telefone = $3, data_batismo = $4,
             local_batismo = $5, pastor_oficiante = $6, status = $7, observacoes = $8
         WHERE id = $9 AND admin_id = $10`,
        [
          (nome || '').trim(),
          (email || '').trim() || null,
          (telefone || '').trim() || null,
          data_batismo,
          (local_batismo || '').trim() || null,
          (pastor_oficiante || '').trim() || null,
          statusValido,
          (observacoes || '').trim() || null,
          req.params.id,
          adminId
        ]
      );

      res.redirect('/batismos?msg=' + encodeURIComponent('Registro de batismo atualizado!'));
    } catch (err) {
      console.error('Erro ao atualizar batismo:', err);
      res.redirect('/batismos?err=' + encodeURIComponent('Erro ao atualizar registro.'));
    }
  });

  // 4. Excluir Batizando
  router.post('/:id/excluir', async (req, res) => {
    const adminId = getAdminId(req);
    try {
      await pgPool.query('DELETE FROM public.batismos WHERE id = $1 AND admin_id = $2', [req.params.id, adminId]);
      res.redirect('/batismos?msg=' + encodeURIComponent('Registro de batismo removido.'));
    } catch (err) {
      console.error('Erro ao excluir batismo:', err);
      res.redirect('/batismos?err=' + encodeURIComponent('Erro ao excluir registro.'));
    }
  });

  // 5. Upload / Personalização do Modelo de Certificado da Igreja
  router.post('/modelo', (req, res, next) => {
    uploadModelo.single('modelo_imagem')(req, res, err => {
      if (err) return res.redirect('/batismos?err=' + encodeURIComponent(err.message));
      next();
    });
  }, async (req, res) => {
    const adminId = getAdminId(req);
    const {
      certificado_texto,
      certificado_versiculo,
      certificado_cor_texto,
      certificado_ocultar_cabecalho,
      remover_modelo
    } = req.body;

    try {
      const atual = await buscarIgrejaConfig(pgPool, adminId);
      let modeloUrl = atual.certificado_modelo_url || null;
      let modeloNome = atual.certificado_modelo_nome || null;

      if (remover_modelo === '1') {
        modeloUrl = null;
        modeloNome = null;
      }
      if (req.file) {
        modeloUrl = `/uploads/certificados/${req.file.filename}`;
        modeloNome = req.file.originalname;
        await uploadsHelper.salvarArquivoDiscoNoBanco(pgPool, req.file.path, modeloUrl, req.file.mimetype).catch(() => {});
      }

      await pgPool.query(
        `UPDATE public.admins
         SET certificado_modelo_url = $1,
             certificado_modelo_nome = $2,
             certificado_texto = $3,
             certificado_versiculo = $4,
             certificado_cor_texto = $5,
             certificado_ocultar_cabecalho = $6
         WHERE id = $7`,
        [
          modeloUrl,
          modeloNome,
          (certificado_texto || '').trim() || null,
          (certificado_versiculo || '').trim() || null,
          (certificado_cor_texto || '#0f172a').trim(),
          certificado_ocultar_cabecalho === '1',
          adminId
        ]
      );

      res.redirect('/batismos?msg=' + encodeURIComponent('Modelo de certificado salvo com sucesso!'));
    } catch (err) {
      console.error('Erro ao salvar modelo de certificado:', err);
      res.redirect('/batismos?err=' + encodeURIComponent('Erro ao salvar modelo de certificado.'));
    }
  });

  // 6. Visualização pronta para Impressão (A4 Paisagem)
  router.get('/:id/certificado', async (req, res) => {
    const adminId = getAdminId(req);
    try {
      const [batRes, igreja] = await Promise.all([
        pgPool.query('SELECT * FROM public.batismos WHERE id = $1 AND admin_id = $2', [req.params.id, adminId]),
        buscarIgrejaConfig(pgPool, adminId)
      ]);
      if (batRes.rows.length === 0) return res.status(404).send('Batizando não encontrado.');

      const batismo = batRes.rows[0];
      const ctx = montarContextoCertificado(batismo, igreja);

      res.render('certificado_batismo', {
        batismo,
        ctx,
        msg: req.query.msg || null,
        err: req.query.err || null
      });
    } catch (err) {
      console.error('Erro ao exibir certificado:', err);
      res.status(500).send('Erro ao exibir certificado.');
    }
  });

  // 7. Gerar PDF do Certificado (inline para imprimir ou download direto)
  router.get('/:id/pdf', async (req, res) => {
    const adminId = getAdminId(req);
    const forceDownload = req.query.download === '1';

    try {
      const [batRes, igreja] = await Promise.all([
        pgPool.query('SELECT * FROM public.batismos WHERE id = $1 AND admin_id = $2', [req.params.id, adminId]),
        buscarIgrejaConfig(pgPool, adminId)
      ]);
      if (batRes.rows.length === 0) return res.status(404).send('Batizando não encontrado.');

      const batismo = batRes.rows[0];
      const ctx = montarContextoCertificado(batismo, igreja);
      if (ctx.modeloUrl) {
        const loadedBg = await uploadsHelper.obterBufferUpload(pgPool, ctx.modeloUrl).catch(() => null);
        if (loadedBg) ctx.modeloBuffer = loadedBg.buffer;
      }
      const pdfBuffer = await gerarCertificadoPdfBuffer(ctx);
      const safeName = (batismo.nome || 'batizando').replace(/[^a-zA-Z0-9_-]/g, '_');

      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader(
        'Content-Disposition',
        `${forceDownload ? 'attachment' : 'inline'}; filename="Certificado_Batismo_${safeName}.pdf"`
      );
      res.send(pdfBuffer);
    } catch (err) {
      console.error('Erro ao gerar PDF do certificado:', err);
      res.status(500).send('Erro ao gerar PDF do certificado.');
    }
  });

  // 8. Enviar Certificado em PDF por E-mail
  router.post('/:id/enviar-email', async (req, res) => {
    const adminId = getAdminId(req);
    const destinoCustom = (req.body.email_destino || '').trim();
    const origem = req.body.origem === 'certificado' ? `/batismos/${req.params.id}/certificado` : '/batismos';

    try {
      const [batRes, igreja] = await Promise.all([
        pgPool.query('SELECT * FROM public.batismos WHERE id = $1 AND admin_id = $2', [req.params.id, adminId]),
        buscarIgrejaConfig(pgPool, adminId)
      ]);
      if (batRes.rows.length === 0) return res.status(404).send('Batizando não encontrado.');

      const batismo = batRes.rows[0];
      const emailDestino = destinoCustom || batismo.email;

      if (!emailDestino) {
        return res.redirect(`${origem}?err=` + encodeURIComponent('Informe um e-mail válido para enviar o certificado.'));
      }

      const ctx = montarContextoCertificado(batismo, igreja);
      if (ctx.modeloUrl) {
        const loadedBg = await uploadsHelper.obterBufferUpload(pgPool, ctx.modeloUrl).catch(() => null);
        if (loadedBg) ctx.modeloBuffer = loadedBg.buffer;
      }
      const pdfBuffer = await gerarCertificadoPdfBuffer(ctx);
      const safeName = (batismo.nome || 'batizando').replace(/[^a-zA-Z0-9_-]/g, '_');

      if (!mailer.isMailConfigured()) {
        return res.redirect(`${origem}?err=` + encodeURIComponent('SMTP não configurado no .env (SMTP_USER / SMTP_PASS). Baixe o PDF para envio manual.'));
      }

      await mailer.enviarEmail({
        fromName: ctx.nomeIgreja,
        to: emailDestino,
        subject: `Certificado de Batismo — ${batismo.nome}`,
        html: `
          <div style="font-family: Arial, sans-serif; color: #0f172a; line-height: 1.6;">
            <h2 style="color: #2563eb;">Parabéns pelo seu batismo, ${escapeHtml(batismo.nome)}!</h2>
            <p>Segue em anexo o seu <strong>Certificado de Batismo em PDF</strong> emitido por <strong>${escapeHtml(ctx.nomeIgreja)}</strong>.</p>
            <p style="color: #475569; font-style: italic;">${escapeHtml(ctx.versiculoFinal)}</p>
            <p>Que Deus abençoe ricamente essa nova caminhada!</p>
          </div>
        `,
        attachments: [
          {
            filename: `Certificado_Batismo_${safeName}.pdf`,
            content: pdfBuffer,
            contentType: 'application/pdf'
          }
        ]
      });

      res.redirect(`${origem}?msg=` + encodeURIComponent(`Certificado em PDF enviado para ${emailDestino}!`));
    } catch (err) {
      console.error('Erro ao enviar certificado por e-mail:', err);
      res.redirect(`${origem}?err=` + encodeURIComponent('Não foi possível enviar o e-mail. Verifique as credenciais SMTP ou baixe o PDF para envio manual.'));
    }
  });

  return router;
};
