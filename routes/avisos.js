const express = require('express');
const permissoes = require('../utils/permissoes');

const router = express.Router();

const CATEGORIAS_AVISO = [
  { key: 'comunicado', label: 'Comunicado / Púlpito', short: 'Púlpito', dot: '#2563EB', badge: 'bg-blue-50 text-blue-700', border: 'border-blue-200/80' },
  { key: 'oracao', label: 'Pedido de Oração', short: 'Oração', dot: '#4F46E5', badge: 'bg-indigo-50 text-indigo-700', border: 'border-indigo-200/80' },
  { key: 'urgente', label: 'Urgente / Atenção', short: 'Urgente', dot: '#E11D48', badge: 'bg-rose-50 text-rose-700', border: 'border-rose-200/90' },
  { key: 'evento', label: 'Evento / Convite', short: 'Eventos', dot: '#10B981', badge: 'bg-emerald-50 text-emerald-700', border: 'border-emerald-200/80' },
  { key: 'ministerio', label: 'Ministérios / Interno', short: 'Ministérios', dot: '#D97706', badge: 'bg-amber-50 text-amber-700', border: 'border-amber-200/80' }
];

const PUBLICOS_AVISO = [
  'Toda a Igreja',
  'Liderança / Pastores',
  'Ministério de Louvor',
  'Jovens',
  'Casais / Famílias',
  'Mulheres',
  'Homens',
  'Intercessão',
  'Diaconato / Acolhimento',
  'Mídia / Sonoplastia'
];

const CATEGORIAS_VALIDAS = CATEGORIAS_AVISO.map(c => c.key);

function getAdminId(req) {
  return req.session.adminId || (req.session.usuario && req.session.usuario.admin_id) || null;
}

function requireAuth(req, res, next) {
  if (req.session.adminId || req.session.usuarioId) return next();
  return res.redirect('/login_usuario');
}

function requireAgendaAvisos(req, res, next) {
  if (permissoes.podeAcessarAgendaAvisos(req)) return next();
  return res.status(403).render('acesso_negado', {
    mensagem: 'O módulo de Avisos é exclusivo para Administradores, Secretaria e Diaconato.'
  });
}

module.exports = function createAvisosRouter(pgPool) {
  router.use(requireAuth);
  router.use(requireAgendaAvisos);
  router.use((req, res, next) => {
    res.locals.CATEGORIAS_AVISO = CATEGORIAS_AVISO;
    res.locals.PUBLICOS_AVISO = PUBLICOS_AVISO;
    next();
  });

  // 1. Mural Principal de Avisos
  router.get('/', async (req, res) => {
    const adminId = getAdminId(req);
    if (!adminId) return res.redirect('/');

    try {
      const result = await pgPool.query(
        `SELECT *
         FROM public.avisos
         WHERE admin_id = $1
         ORDER BY
           COALESCE(concluido, false) ASC,
           COALESCE(fixado, false) DESC,
           CASE WHEN categoria = 'urgente' THEN 0 ELSE 1 END,
           id DESC`,
        [adminId]
      );

      res.render('avisos', {
        avisos: result.rows,
        msg: req.query.msg || null,
        err: req.query.err || null
      });
    } catch (err) {
      console.error('Erro ao buscar avisos:', err);
      res.status(500).send('Erro ao buscar avisos.');
    }
  });

  // 2. Criar Aviso
  router.post('/', async (req, res) => {
    const adminId = getAdminId(req);
    if (!adminId) return res.redirect('/');

    const { texto, descricao, categoria, publico_alvo, data_validade, fixado } = req.body;
    const tituloLimpo = (texto || '').trim();
    if (!tituloLimpo) {
      return res.redirect('/avisos?err=' + encodeURIComponent('O título do aviso é obrigatório.'));
    }

    const catValida = CATEGORIAS_VALIDAS.includes(categoria) ? categoria : 'comunicado';
    const isFixado = fixado === '1' || fixado === 'on' || fixado === 'true';

    try {
      await pgPool.query(
        `INSERT INTO public.avisos (admin_id, texto, descricao, categoria, publico_alvo, data_validade, fixado, concluido)
         VALUES ($1, $2, $3, $4, $5, $6, $7, false)`,
        [
          adminId,
          tituloLimpo,
          (descricao || '').trim() || null,
          catValida,
          (publico_alvo || 'Toda a Igreja').trim(),
          data_validade ? data_validade : null,
          isFixado
        ]
      );
      res.redirect('/avisos?msg=' + encodeURIComponent('Aviso publicado no mural!'));
    } catch (err) {
      console.error('Erro ao criar aviso:', err);
      res.redirect('/avisos?err=' + encodeURIComponent('Erro ao publicar aviso.'));
    }
  });

  // 3. Editar Aviso
  router.post('/:id/editar', async (req, res) => {
    const adminId = getAdminId(req);
    const { texto, descricao, categoria, publico_alvo, data_validade, fixado } = req.body;
    const catValida = CATEGORIAS_VALIDAS.includes(categoria) ? categoria : 'comunicado';
    const isFixado = fixado === '1' || fixado === 'on' || fixado === 'true';

    try {
      await pgPool.query(
        `UPDATE public.avisos
         SET texto = $1, descricao = $2, categoria = $3, publico_alvo = $4,
             data_validade = $5, fixado = $6
         WHERE id = $7 AND admin_id = $8`,
        [
          (texto || '').trim(),
          (descricao || '').trim() || null,
          catValida,
          (publico_alvo || 'Toda a Igreja').trim(),
          data_validade ? data_validade : null,
          isFixado,
          req.params.id,
          adminId
        ]
      );
      res.redirect('/avisos?msg=' + encodeURIComponent('Aviso atualizado com sucesso!'));
    } catch (err) {
      console.error('Erro ao editar aviso:', err);
      res.redirect('/avisos?err=' + encodeURIComponent('Erro ao atualizar aviso.'));
    }
  });

  // 4. Fixar / Desafixar no Topo
  router.post('/:id/pin', async (req, res) => {
    const adminId = getAdminId(req);
    try {
      await pgPool.query(
        'UPDATE public.avisos SET fixado = NOT COALESCE(fixado, false) WHERE id = $1 AND admin_id = $2',
        [req.params.id, adminId]
      );
      res.redirect('/avisos');
    } catch (err) {
      console.error('Erro ao fixar aviso:', err);
      res.status(500).send('Erro ao fixar aviso.');
    }
  });

  // 5. Marcar como Concluído / Reativar
  router.post('/:id/toggle', async (req, res) => {
    const adminId = getAdminId(req);
    try {
      await pgPool.query(
        'UPDATE public.avisos SET concluido = NOT COALESCE(concluido, false) WHERE id = $1 AND admin_id = $2',
        [req.params.id, adminId]
      );
      res.redirect('/avisos');
    } catch (err) {
      console.error('Erro ao alternar status do aviso:', err);
      res.status(500).send('Erro ao atualizar aviso.');
    }
  });

  // 6. Excluir Aviso
  router.post('/:id/delete', async (req, res) => {
    const adminId = getAdminId(req);
    try {
      await pgPool.query('DELETE FROM public.avisos WHERE id = $1 AND admin_id = $2', [req.params.id, adminId]);
      res.redirect('/avisos?msg=' + encodeURIComponent('Aviso excluído.'));
    } catch (err) {
      console.error('Erro ao excluir aviso:', err);
      res.status(500).send('Erro ao excluir aviso.');
    }
  });

  return router;
};
