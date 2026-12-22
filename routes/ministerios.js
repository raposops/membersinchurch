const express = require('express');
const permissoes = require('../utils/permissoes');

const router = express.Router();

function getAdminId(req) {
  return req.session.adminId || (req.session.usuario && req.session.usuario.admin_id) || null;
}

function requireAuth(req, res, next) {
  if (req.session.adminId || req.session.usuarioId) return next();
  return res.redirect('/login_usuario');
}

function podeGerenciarMinisterios(req) {
  return permissoes.temAlgumCargo(req, ['pastores', 'secretaria', 'tesouraria']);
}

function requireGerenciar(req, res, next) {
  if (podeGerenciarMinisterios(req)) return next();
  return res.status(403).render('acesso_negado', {
    mensagem: 'Apenas administradores, pastores, secretaria ou tesouraria podem gerenciar ministérios e inscrições.'
  });
}

function rotuloModuloPorCargo(cargoKey) {
  switch (cargoKey) {
    case 'tesouraria':
      return 'Módulo Financeiro';
    case 'secretaria':
    case 'diaconato':
      return 'Agenda e Avisos';
    case 'membro_louvor':
    case 'louvor':
      return 'Módulo de Louvor';
    case 'membro_jovens':
    case 'jovens':
      return 'Ministério de Jovens';
    case 'pastores':
    case 'pastoresaux':
      return 'Gestão Pastoral';
    default:
      return null;
  }
}

module.exports = function createMinisteriosRouter(pgPool) {
  router.use(requireAuth);

  // Listar ministérios com seus membros inscritos (puxados exclusivamente da base de membros)
  router.get('/', async (req, res) => {
    const adminId = getAdminId(req);
    if (!adminId) return res.redirect('/');

    try {
      const [minRes, membrosRes, vinculosRes] = await Promise.all([
        pgPool.query(
          'SELECT id, nome, descricao, admin_id FROM public.ministerios WHERE admin_id = $1 ORDER BY LOWER(nome) ASC',
          [adminId]
        ),
        pgPool.query(
          'SELECT id, nome, email, telefone, foto, ministerio_id FROM public.membros WHERE admin_id = $1 ORDER BY LOWER(nome) ASC',
          [adminId]
        ),
        pgPool.query(
          `SELECT mm.membro_id, mm.ministerio_id, mm.criado_em
           FROM public.membro_ministerios mm
           JOIN public.membros m ON m.id = mm.membro_id
           JOIN public.ministerios min ON min.id = mm.ministerio_id
           WHERE m.admin_id = $1 AND min.admin_id = $1`,
          [adminId]
        )
      ]);

      const membrosPorId = new Map();
      for (const m of membrosRes.rows) {
        membrosPorId.set(Number(m.id), m);
      }

      // Mapa ministerio_id -> Map(membro_id -> membro)
      const membrosPorMinisterio = new Map();
      const membrosUnicos = new Set();

      const adicionarVinculo = (minId, membroId) => {
        const m = membrosPorId.get(Number(membroId));
        if (!m) return;
        const key = Number(minId);
        if (!membrosPorMinisterio.has(key)) {
          membrosPorMinisterio.set(key, new Map());
        }
        membrosPorMinisterio.get(key).set(Number(m.id), m);
        membrosUnicos.add(Number(m.id));
      };

      for (const v of vinculosRes.rows) {
        adicionarVinculo(v.ministerio_id, v.membro_id);
      }

      // Compatibilidade com vínculos legados em membros.ministerio_id
      for (const m of membrosRes.rows) {
        if (m.ministerio_id) {
          adicionarVinculo(m.ministerio_id, m.id);
        }
      }

      let totalVinculos = 0;
      const ministerios = minRes.rows.map(min => {
        const mapa = membrosPorMinisterio.get(Number(min.id));
        const listaMembros = mapa
          ? Array.from(mapa.values()).sort((a, b) => a.nome.localeCompare(b.nome, 'pt-BR'))
          : [];
        totalVinculos += listaMembros.length;
        const cargoMapeado = permissoes.mapearNomeMinisterioParaCargo(min.nome);
        return {
          ...min,
          membros: listaMembros,
          membroIds: listaMembros.map(m => Number(m.id)),
          cargoMapeado,
          moduloDesbloqueado: rotuloModuloPorCargo(cargoMapeado)
        };
      });

      res.render('ministerios', {
        ministerios,
        todosMembros: membrosRes.rows,
        podeGerenciarMinisterios: podeGerenciarMinisterios(req),
        stats: {
          totalMinisterios: ministerios.length,
          totalVinculos,
          membrosServindo: membrosUnicos.size,
          totalMembros: membrosRes.rows.length
        },
        msg: req.query.msg || null,
        err: req.query.err || null
      });
    } catch (err) {
      console.error('Erro ao carregar ministérios:', err);
      res.status(500).send('Erro ao carregar ministérios.');
    }
  });

  // Criar novo ministério
  router.post('/', requireGerenciar, async (req, res) => {
    const adminId = getAdminId(req);
    const nome = (req.body.nome || '').trim();
    const descricao = (req.body.descricao || '').trim() || null;

    if (!nome) {
      return res.redirect('/ministerios?err=' + encodeURIComponent('Informe o nome do ministério.'));
    }

    try {
      const dup = await pgPool.query(
        'SELECT id FROM public.ministerios WHERE admin_id = $1 AND LOWER(nome) = LOWER($2) LIMIT 1',
        [adminId, nome]
      );
      if (dup.rows.length > 0) {
        return res.redirect('/ministerios?err=' + encodeURIComponent(`Já existe um ministério chamado "${nome}".`));
      }

      await pgPool.query(
        'INSERT INTO public.ministerios (nome, descricao, admin_id) VALUES ($1, $2, $3)',
        [nome, descricao, adminId]
      );

      res.redirect('/ministerios?msg=' + encodeURIComponent(`Ministério "${nome}" criado com sucesso!`));
    } catch (err) {
      console.error('Erro ao criar ministério:', err);
      res.redirect('/ministerios?err=' + encodeURIComponent('Erro ao criar ministério.'));
    }
  });

  // Editar nome/descrição do ministério
  router.post('/:id/editar', requireGerenciar, async (req, res) => {
    const adminId = getAdminId(req);
    const minId = parseInt(req.params.id, 10);
    const nome = (req.body.nome || '').trim();
    const descricao = (req.body.descricao || '').trim() || null;

    if (!Number.isFinite(minId) || !nome) {
      return res.redirect('/ministerios?err=' + encodeURIComponent('Dados inválidos para edição do ministério.'));
    }

    try {
      const dup = await pgPool.query(
        'SELECT id FROM public.ministerios WHERE admin_id = $1 AND LOWER(nome) = LOWER($2) AND id <> $3 LIMIT 1',
        [adminId, nome, minId]
      );
      if (dup.rows.length > 0) {
        return res.redirect('/ministerios?err=' + encodeURIComponent(`Já existe outro ministério chamado "${nome}".`));
      }

      await pgPool.query(
        'UPDATE public.ministerios SET nome = $1, descricao = $2 WHERE id = $3 AND admin_id = $4',
        [nome, descricao, minId, adminId]
      );
      res.redirect('/ministerios?msg=' + encodeURIComponent('Ministério atualizado!'));
    } catch (err) {
      console.error('Erro ao atualizar ministério:', err);
      res.redirect('/ministerios?err=' + encodeURIComponent('Erro ao atualizar ministério.'));
    }
  });

  // Excluir ministério
  router.post('/:id/excluir', requireGerenciar, async (req, res) => {
    const adminId = getAdminId(req);
    const minId = parseInt(req.params.id, 10);
    if (!Number.isFinite(minId)) return res.redirect('/ministerios');

    try {
      await pgPool.query(
        'UPDATE public.membros SET ministerio_id = NULL WHERE ministerio_id = $1 AND admin_id = $2',
        [minId, adminId]
      );
      await pgPool.query(
        'DELETE FROM public.membro_ministerios WHERE ministerio_id = $1',
        [minId]
      );
      await pgPool.query(
        'DELETE FROM public.ministerios WHERE id = $1 AND admin_id = $2',
        [minId, adminId]
      );
      res.redirect('/ministerios?msg=' + encodeURIComponent('Ministério excluído.'));
    } catch (err) {
      console.error('Erro ao excluir ministério:', err);
      res.redirect('/ministerios?err=' + encodeURIComponent('Erro ao excluir ministério.'));
    }
  });

  // Inscrever membro da igreja no ministério (OBRIGATORIAMENTE puxado de public.membros)
  router.post('/:id/membros', requireGerenciar, async (req, res) => {
    const adminId = getAdminId(req);
    const minId = parseInt(req.params.id, 10);
    const membroId = parseInt(req.body.membro_id, 10);

    if (!Number.isFinite(minId) || !Number.isFinite(membroId)) {
      return res.redirect('/ministerios?err=' + encodeURIComponent('Selecione um membro cadastrado na base da igreja.'));
    }

    try {
      const [minRes, membroRes] = await Promise.all([
        pgPool.query('SELECT id, nome FROM public.ministerios WHERE id = $1 AND admin_id = $2', [minId, adminId]),
        pgPool.query('SELECT id, nome, telefone, email FROM public.membros WHERE id = $1 AND admin_id = $2', [membroId, adminId])
      ]);

      if (minRes.rows.length === 0) {
        return res.redirect('/ministerios?err=' + encodeURIComponent('Ministério não encontrado.'));
      }
      if (membroRes.rows.length === 0) {
        return res.redirect('/ministerios?err=' + encodeURIComponent('Membro não encontrado na base da igreja. Cadastre-o primeiro em Membros.'));
      }

      const ministerio = minRes.rows[0];
      const membro = membroRes.rows[0];

      await pgPool.query(
        `INSERT INTO public.membro_ministerios (membro_id, ministerio_id)
         VALUES ($1, $2)
         ON CONFLICT (membro_id, ministerio_id) DO NOTHING`,
        [membro.id, ministerio.id]
      );

      // Se o ministério for de Louvor/Música, sincroniza automaticamente com a equipe de louvor
      const cargoMapeado = permissoes.mapearNomeMinisterioParaCargo(ministerio.nome);
      if (cargoMapeado === 'membro_louvor') {
        const existeEq = await pgPool.query(
          `SELECT id FROM public.equipe_louvor
           WHERE admin_id = $1 AND (membro_id = $2 OR ($3 <> '' AND LOWER(email) = LOWER($3)))
           LIMIT 1`,
          [adminId, membro.id, (membro.email || '').trim()]
        );
        if (existeEq.rows.length === 0) {
          await pgPool.query(
            `INSERT INTO public.equipe_louvor (admin_id, membro_id, nome, funcao, telefone, email, ativo)
             VALUES ($1, $2, $3, 'Equipe de Louvor', $4, $5, true)`,
            [adminId, membro.id, membro.nome, membro.telefone || null, membro.email || null]
          );
        }
      }

      // Se o ministério for de Jovens/Juventude, sincroniza com jovens_participantes
      if (cargoMapeado === 'membro_jovens') {
        await pgPool.query(
          `INSERT INTO public.jovens_participantes (admin_id, membro_id, papel, ativo)
           VALUES ($1, $2, 'participante', true)
           ON CONFLICT (admin_id, membro_id) DO NOTHING`,
          [adminId, membro.id]
        );
      }

      res.redirect('/ministerios?msg=' + encodeURIComponent(`${membro.nome} inscrito(a) no ministério ${ministerio.nome}!`));
    } catch (err) {
      console.error('Erro ao inscrever membro no ministério:', err);
      res.redirect('/ministerios?err=' + encodeURIComponent('Erro ao inscrever membro no ministério.'));
    }
  });

  // Remover membro do ministério
  router.post('/:id/membros/:membroId/remover', requireGerenciar, async (req, res) => {
    const adminId = getAdminId(req);
    const minId = parseInt(req.params.id, 10);
    const membroId = parseInt(req.params.membroId, 10);

    if (!Number.isFinite(minId) || !Number.isFinite(membroId)) {
      return res.redirect('/ministerios');
    }

    try {
      const valid = await pgPool.query(
        `SELECT min.nome AS ministerio_nome, m.nome AS membro_nome
         FROM public.ministerios min, public.membros m
         WHERE min.id = $1 AND min.admin_id = $2 AND m.id = $3 AND m.admin_id = $2`,
        [minId, adminId, membroId]
      );
      if (valid.rows.length === 0) {
        return res.redirect('/ministerios?err=' + encodeURIComponent('Vínculo não encontrado.'));
      }

      await pgPool.query(
        'DELETE FROM public.membro_ministerios WHERE ministerio_id = $1 AND membro_id = $2',
        [minId, membroId]
      );
      await pgPool.query(
        'UPDATE public.membros SET ministerio_id = NULL WHERE id = $1 AND ministerio_id = $2 AND admin_id = $3',
        [membroId, minId, adminId]
      );

      res.redirect('/ministerios?msg=' + encodeURIComponent(`${valid.rows[0].membro_nome} removido(a) do ministério ${valid.rows[0].ministerio_nome}.`));
    } catch (err) {
      console.error('Erro ao remover membro do ministério:', err);
      res.redirect('/ministerios?err=' + encodeURIComponent('Erro ao remover membro do ministério.'));
    }
  });

  return router;
};
