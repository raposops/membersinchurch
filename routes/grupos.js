const express = require('express');

const router = express.Router();

const DIAS_SEMANA = [
  'Segunda-feira',
  'Terça-feira',
  'Quarta-feira',
  'Quinta-feira',
  'Sexta-feira',
  'Sábado',
  'Domingo'
];

const PERFIS_GRUPO = [
  'Geral / Famílias',
  'Jovens',
  'Casais',
  'Mulheres',
  'Homens',
  'Adolescentes',
  'Melhor Idade'
];

const UFS = [
  'AC','AL','AP','AM','BA','CE','DF','ES','GO','MA','MT','MS','MG',
  'PA','PB','PR','PE','PI','RJ','RN','RS','RO','RR','SC','SP','SE','TO'
];

function getAdminId(req) {
  return req.session.adminId || (req.session.usuario && req.session.usuario.admin_id) || null;
}

function requireAuth(req, res, next) {
  if (req.session.adminId || req.session.usuarioId) return next();
  return res.redirect('/login_usuario');
}

function parseCoord(val) {
  if (val === undefined || val === null || String(val).trim() === '') return null;
  const num = Number(String(val).replace(',', '.'));
  return Number.isFinite(num) ? num : null;
}

module.exports = function createGruposRouter(pgPool) {
  router.use(requireAuth);
  router.use((req, res, next) => {
    res.locals.DIAS_SEMANA = DIAS_SEMANA;
    res.locals.PERFIS_GRUPO = PERFIS_GRUPO;
    res.locals.UFS = UFS;
    next();
  });

  // Listar grupos + mapa geral com todos os pontos
  router.get('/', async (req, res) => {
    const adminId = getAdminId(req);
    if (!adminId) return res.redirect('/');

    try {
      const [gruposRes, membrosRes] = await Promise.all([
        pgPool.query(
          'SELECT * FROM public.grupos_caseiros WHERE admin_id = $1 ORDER BY LOWER(nome) ASC, id DESC',
          [adminId]
        ),
        pgPool.query(
          "SELECT id, nome, telefone FROM public.membros WHERE admin_id = $1 AND telefone IS NOT NULL AND trim(telefone) <> '' ORDER BY LOWER(nome) ASC",
          [adminId]
        )
      ]);

      res.render('grupos', {
        grupos: gruposRes.rows,
        membrosContato: membrosRes.rows,
        msg: req.query.msg || null,
        err: req.query.err || null
      });
    } catch (err) {
      console.error('Erro ao buscar grupos caseiros:', err);
      res.status(500).send('Erro ao buscar grupos caseiros.');
    }
  });

  // Formulário novo grupo
  router.get('/novo', async (req, res) => {
    const adminId = getAdminId(req);
    if (!adminId) return res.redirect('/');
    try {
      const membrosRes = await pgPool.query(
        'SELECT id, nome, telefone, email FROM public.membros WHERE admin_id = $1 ORDER BY LOWER(nome) ASC',
        [adminId]
      );
      res.render('cadastrar_grupo', {
        grupo: null,
        membrosBase: membrosRes.rows,
        err: req.query.err || null
      });
    } catch (err) {
      console.error('Erro ao carregar membros para grupo:', err);
      res.render('cadastrar_grupo', { grupo: null, membrosBase: [], err: req.query.err || null });
    }
  });

  // Salvar novo grupo
  router.post('/salvar', async (req, res) => {
    const adminId = getAdminId(req);
    if (!adminId) return res.redirect('/');

    const {
      nome,
      lideres,
      anfitrioes,
      telefone,
      email_anfitrioes,
      dia_reuniao,
      dia,
      horario,
      cep,
      endereco,
      numero,
      complemento,
      bairro,
      cidade,
      estado,
      latitude,
      longitude,
      perfil_publico,
      observacoes
    } = req.body;

    const nomeLimpo = (nome || '').trim();
    const anfitrioesLimpo = (anfitrioes || '').trim();
    const enderecoLimpo = (endereco || '').trim();
    const diaFinal = (dia_reuniao || dia || '').trim() || null;

    if (!nomeLimpo || !anfitrioesLimpo || !enderecoLimpo) {
      return res.redirect('/grupos/novo?err=' + encodeURIComponent('Preencha nome do grupo, anfitriões e endereço.'));
    }

    try {
      await pgPool.query(
        `INSERT INTO public.grupos_caseiros (
          admin_id, nome, lideres, anfitrioes, telefone, email_anfitrioes,
          dia_reuniao, horario, cep, endereco, numero, complemento, bairro,
          cidade, estado, latitude, longitude, perfil_publico, observacoes
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19)`,
        [
          adminId,
          nomeLimpo,
          (lideres || '').trim() || null,
          anfitrioesLimpo,
          (telefone || '').trim() || null,
          (email_anfitrioes || '').trim() || null,
          diaFinal,
          (horario || '').trim() || null,
          (cep || '').trim() || null,
          enderecoLimpo,
          (numero || '').trim() || null,
          (complemento || '').trim() || null,
          (bairro || '').trim() || null,
          (cidade || '').trim() || null,
          (estado || '').trim() || null,
          parseCoord(latitude),
          parseCoord(longitude),
          (perfil_publico || '').trim() || null,
          (observacoes || '').trim() || null
        ]
      );

      res.redirect('/grupos?msg=' + encodeURIComponent('Grupo caseiro cadastrado com sucesso!'));
    } catch (err) {
      console.error('Erro ao salvar grupo caseiro:', err);
      res.redirect('/grupos/novo?err=' + encodeURIComponent('Erro ao salvar grupo caseiro.'));
    }
  });

  // Formulário editar grupo
  router.get('/editar/:id', async (req, res) => {
    const adminId = getAdminId(req);
    if (!adminId) return res.redirect('/');

    try {
      const [result, membrosRes] = await Promise.all([
        pgPool.query(
          'SELECT * FROM public.grupos_caseiros WHERE id = $1 AND admin_id = $2',
          [req.params.id, adminId]
        ),
        pgPool.query(
          'SELECT id, nome, telefone, email FROM public.membros WHERE admin_id = $1 ORDER BY LOWER(nome) ASC',
          [adminId]
        )
      ]);
      if (result.rows.length === 0) return res.status(404).send('Grupo caseiro não encontrado.');

      res.render('cadastrar_grupo', {
        grupo: result.rows[0],
        membrosBase: membrosRes.rows,
        err: req.query.err || null
      });
    } catch (err) {
      console.error('Erro ao carregar grupo para edição:', err);
      res.status(500).send('Erro ao carregar grupo.');
    }
  });

  // Atualizar grupo
  router.post('/editar/:id', async (req, res) => {
    const adminId = getAdminId(req);
    if (!adminId) return res.redirect('/');

    const {
      nome,
      lideres,
      anfitrioes,
      telefone,
      email_anfitrioes,
      dia_reuniao,
      dia,
      horario,
      cep,
      endereco,
      numero,
      complemento,
      bairro,
      cidade,
      estado,
      latitude,
      longitude,
      perfil_publico,
      observacoes
    } = req.body;

    const diaFinal = (dia_reuniao || dia || '').trim() || null;

    try {
      await pgPool.query(
        `UPDATE public.grupos_caseiros
         SET nome = $1,
             lideres = $2,
             anfitrioes = $3,
             telefone = $4,
             email_anfitrioes = $5,
             dia_reuniao = $6,
             horario = $7,
             cep = $8,
             endereco = $9,
             numero = $10,
             complemento = $11,
             bairro = $12,
             cidade = $13,
             estado = $14,
             latitude = $15,
             longitude = $16,
             perfil_publico = $17,
             observacoes = $18,
             atualizado_em = CURRENT_TIMESTAMP
         WHERE id = $19 AND admin_id = $20`,
        [
          (nome || '').trim(),
          (lideres || '').trim() || null,
          (anfitrioes || '').trim(),
          (telefone || '').trim() || null,
          (email_anfitrioes || '').trim() || null,
          diaFinal,
          (horario || '').trim() || null,
          (cep || '').trim() || null,
          (endereco || '').trim(),
          (numero || '').trim() || null,
          (complemento || '').trim() || null,
          (bairro || '').trim() || null,
          (cidade || '').trim() || null,
          (estado || '').trim() || null,
          parseCoord(latitude),
          parseCoord(longitude),
          (perfil_publico || '').trim() || null,
          (observacoes || '').trim() || null,
          req.params.id,
          adminId
        ]
      );

      res.redirect('/grupos?msg=' + encodeURIComponent('Grupo caseiro atualizado com sucesso!'));
    } catch (err) {
      console.error('Erro ao atualizar grupo caseiro:', err);
      res.redirect(`/grupos/editar/${req.params.id}?err=` + encodeURIComponent('Erro ao atualizar grupo.'));
    }
  });

  // Excluir grupo
  router.post('/excluir/:id', async (req, res) => {
    const adminId = getAdminId(req);
    if (!adminId) return res.redirect('/');

    try {
      await pgPool.query(
        'DELETE FROM public.grupos_caseiros WHERE id = $1 AND admin_id = $2',
        [req.params.id, adminId]
      );
      res.redirect('/grupos?msg=' + encodeURIComponent('Grupo caseiro excluído.'));
    } catch (err) {
      console.error('Erro ao excluir grupo caseiro:', err);
      res.status(500).send('Erro ao excluir grupo.');
    }
  });

  return router;
};
