const express = require('express');
const permissoes = require('../utils/permissoes');

const router = express.Router();

const CATEGORIAS_JOVENS = [
  { key: 'culto_jovem', label: 'Culto Jovem', badge: 'bg-blue-50 text-blue-700 border-blue-200', icon: 'flame' },
  { key: 'celula', label: 'Célula / Encontro', badge: 'bg-indigo-50 text-indigo-700 border-indigo-200', icon: 'users' },
  { key: 'vigilia', label: 'Vigília', badge: 'bg-violet-50 text-violet-700 border-violet-200', icon: 'moon' },
  { key: 'acampamento', label: 'Acampamento / Retiro', badge: 'bg-emerald-50 text-emerald-700 border-emerald-200', icon: 'tent' },
  { key: 'confraternizacao', label: 'Confraternização', badge: 'bg-amber-50 text-amber-700 border-amber-200', icon: 'sparkles' },
  { key: 'acao_social', label: 'Ação Social', badge: 'bg-rose-50 text-rose-700 border-rose-200', icon: 'heart-handshake' },
  { key: 'evangelismo', label: 'Evangelismo', badge: 'bg-cyan-50 text-cyan-700 border-cyan-200', icon: 'megaphone' },
  { key: 'esporte', label: 'Esporte & Lazer', badge: 'bg-lime-50 text-lime-700 border-lime-200', icon: 'trophy' }
];

const PAPEIS_JOVENS = [
  { key: 'lider_geral', label: 'Líder Geral', isLider: true, badge: 'bg-blue-600 text-white' },
  { key: 'vice_lider', label: 'Vice-Líder', isLider: true, badge: 'bg-indigo-100 text-indigo-800' },
  { key: 'coordenador', label: 'Coordenador de Área', isLider: true, badge: 'bg-violet-100 text-violet-800' },
  { key: 'participante', label: 'Participante / Jovem', isLider: false, badge: 'bg-slate-100 text-slate-700' }
];

const AREAS_JOVENS = [
  'Direção Geral',
  'Comunicação & Mídia',
  'Acolhimento & Integração',
  'Intercessão & Oração',
  'Eventos & Acampamentos',
  'Esportes & Lazer',
  'Discipulado & Estudo Bíblico',
  'Ação Social & Evangelismo',
  'Louvor / Apoio Técnico'
];

const STATUS_EVENTO = [
  { key: 'confirmado', label: 'Confirmado', badge: 'bg-emerald-50 text-emerald-700 border-emerald-200' },
  { key: 'inscricoes_abertas', label: 'Inscrições Abertas', badge: 'bg-blue-50 text-blue-700 border-blue-200' },
  { key: 'realizado', label: 'Realizado', badge: 'bg-slate-100 text-slate-600 border-slate-200' },
  { key: 'cancelado', label: 'Cancelado', badge: 'bg-rose-50 text-rose-700 border-rose-200' }
];

const PAPEIS_VALIDOS = new Set(PAPEIS_JOVENS.map(p => p.key));
const CATEGORIAS_VALIDAS = new Set(CATEGORIAS_JOVENS.map(c => c.key));
const STATUS_VALIDOS = new Set(STATUS_EVENTO.map(s => s.key));

function getAdminId(req) {
  return req.session.adminId || (req.session.usuario && req.session.usuario.admin_id) || null;
}

function getNomeUsuario(req) {
  return (req.session && (req.session.adminNome || (req.session.usuario && req.session.usuario.nome))) || 'Membro';
}

function parseDecimal(val) {
  if (val === undefined || val === null || String(val).trim() === '') return null;
  const num = Number(String(val).replace(',', '.'));
  return Number.isFinite(num) && num >= 0 ? num : null;
}

function formatarDataISO(d) {
  if (!d) return '';
  if (d instanceof Date) {
    return d.toISOString().slice(0, 10);
  }
  return String(d).slice(0, 10);
}

module.exports = function createJovensRouter(pgPool) {
  // Autenticação + Permissão de acesso ao Ministério de Jovens
  router.use((req, res, next) => {
    if (!req.session || (!req.session.adminId && !req.session.usuarioId)) {
      return res.redirect('/login_usuario');
    }
    if (!permissoes.podeAcessarJovens(req)) {
      return res.status(403).render('acesso_negado', {
        mensagem: 'O módulo Ministério de Jovens é restrito a participantes/líderes dos Jovens e ao Administrador da igreja.'
      });
    }
    res.locals.isLiderJovens = permissoes.podeLiderarJovens(req);
    res.locals.CATEGORIAS_JOVENS = CATEGORIAS_JOVENS;
    res.locals.PAPEIS_JOVENS = PAPEIS_JOVENS;
    res.locals.AREAS_JOVENS = AREAS_JOVENS;
    res.locals.STATUS_EVENTO = STATUS_EVENTO;
    next();
  });

  function requireLider(req, res, next) {
    if (permissoes.podeLiderarJovens(req)) return next();
    return res.status(403).render('acesso_negado', {
      mensagem: 'Apenas líderes do Ministério de Jovens ou administradores podem realizar esta ação.'
    });
  }

  // Helper: encontra o participante vinculado ao usuário logado (se existir)
  async function obterMeuParticipante(adminId, req) {
    const usuario = req.session && req.session.usuario;
    if (!usuario) return null;
    const membroId = usuario.membro_id || null;
    const emailTrim = (usuario.email || '').trim();
    if (!membroId && !emailTrim) return null;

    const r = await pgPool.query(
      `SELECT jp.id, jp.membro_id, jp.papel, m.nome
       FROM public.jovens_participantes jp
       JOIN public.membros m ON m.id = jp.membro_id
       WHERE jp.admin_id = $1 AND jp.ativo = true
         AND (($2::int IS NOT NULL AND jp.membro_id = $2::int) OR ($3 <> '' AND LOWER(m.email) = LOWER($3)))
       LIMIT 1`,
      [adminId, membroId, emailTrim]
    );
    return r.rows[0] || null;
  }

  // =========================================================================
  // 1. PAINEL & PROGRAMAÇÃO (/jovens)
  // =========================================================================
  router.get('/', async (req, res) => {
    const adminId = getAdminId(req);
    if (!adminId) return res.redirect('/');

    try {
      const mesAtual = new Date().getMonth() + 1;

      const [eventosRes, presencasRes, participantesRes, devocionalRes, meuPart] = await Promise.all([
        pgPool.query(
          `SELECT * FROM public.jovens_eventos
           WHERE admin_id = $1
           ORDER BY data_evento ASC, horario ASC, id DESC`,
          [adminId]
        ),
        pgPool.query(
          `SELECT pr.evento_id, pr.participante_id, pr.status, m.nome AS membro_nome
           FROM public.jovens_presencas pr
           JOIN public.jovens_eventos ev ON ev.id = pr.evento_id
           JOIN public.jovens_participantes jp ON jp.id = pr.participante_id
           JOIN public.membros m ON m.id = jp.membro_id
           WHERE ev.admin_id = $1`,
          [adminId]
        ),
        pgPool.query(
          `SELECT jp.*, m.nome, m.telefone, m.email, m.data_nascimento, m.foto
           FROM public.jovens_participantes jp
           JOIN public.membros m ON m.id = jp.membro_id
           WHERE jp.admin_id = $1
           ORDER BY
             CASE jp.papel
               WHEN 'lider_geral' THEN 1
               WHEN 'vice_lider' THEN 2
               WHEN 'coordenador' THEN 3
               ELSE 4
             END,
             LOWER(m.nome) ASC`,
          [adminId]
        ),
        pgPool.query(
          `SELECT * FROM public.jovens_devocionais
           WHERE admin_id = $1
           ORDER BY fixado DESC, criado_em DESC
           LIMIT 1`,
          [adminId]
        ),
        obterMeuParticipante(adminId, req)
      ]);

      // Agrupa presenças por evento
      const presencasPorEvento = new Map();
      for (const p of presencasRes.rows) {
        const k = Number(p.evento_id);
        if (!presencasPorEvento.has(k)) presencasPorEvento.set(k, []);
        presencasPorEvento.get(k).push(p);
      }

      const hojeISO = new Date().toISOString().slice(0, 10);
      const eventosEnriquecidos = eventosRes.rows.map(ev => {
        const dataISO = formatarDataISO(ev.data_evento);
        const listaPr = presencasPorEvento.get(Number(ev.id)) || [];
        const confirmados = listaPr.filter(p => p.status === 'confirmado' || p.status === 'presente');
        const presentes = listaPr.filter(p => p.status === 'presente');
        const minhaPresenca = meuPart
          ? listaPr.find(p => Number(p.participante_id) === Number(meuPart.id))
          : null;
        return {
          ...ev,
          data_iso: dataISO,
          passado: dataISO < hojeISO || ev.status === 'realizado',
          presencas: listaPr,
          totalConfirmados: confirmados.length,
          totalPresentes: presentes.length,
          meuStatus: minhaPresenca ? minhaPresenca.status : null
        };
      });

      const proximosEventos = eventosEnriquecidos.filter(e => !e.passado && e.status !== 'cancelado');
      const eventosPassados = eventosEnriquecidos.filter(e => e.passado || e.status === 'cancelado').reverse();

      const participantesAtivos = participantesRes.rows.filter(p => p.ativo);
      const lideres = participantesAtivos.filter(p => ['lider_geral', 'vice_lider', 'coordenador'].includes(p.papel));

      const aniversariantesMes = participantesAtivos
        .filter(p => {
          if (!p.data_nascimento) return false;
          const dt = new Date(p.data_nascimento);
          return !Number.isNaN(dt.getTime()) && (dt.getUTCMonth() + 1) === mesAtual;
        })
        .map(p => ({
          ...p,
          diaAniversario: new Date(p.data_nascimento).getUTCDate()
        }))
        .sort((a, b) => a.diaAniversario - b.diaAniversario);

      res.render('jovens/index', {
        proximosEventos,
        eventosPassados,
        proximoDestaque: proximosEventos[0] || null,
        participantesAtivos,
        lideres,
        aniversariantesMes,
        devocionalDestaque: devocionalRes.rows[0] || null,
        meuParticipante: meuPart,
        stats: {
          totalLideres: lideres.length,
          totalParticipantes: participantesAtivos.length,
          totalProximos: proximosEventos.length,
          totalAniversariantes: aniversariantesMes.length
        },
        msg: req.query.msg || null,
        err: req.query.err || null
      });
    } catch (err) {
      console.error('Erro ao carregar Ministério de Jovens:', err);
      res.status(500).send('Erro ao carregar Ministério de Jovens.');
    }
  });

  // Criar evento na programação
  router.post('/eventos', requireLider, async (req, res) => {
    const adminId = getAdminId(req);
    const {
      titulo, categoria, data_evento, horario, local,
      tema_pregador, descricao, valor_inscricao, status, destaque
    } = req.body;

    const tituloLimpo = (titulo || '').trim();
    if (!tituloLimpo || !data_evento) {
      return res.redirect('/jovens?err=' + encodeURIComponent('Informe título e data do evento.'));
    }

    const catFinal = CATEGORIAS_VALIDAS.has(categoria) ? categoria : 'culto_jovem';
    const statusFinal = STATUS_VALIDOS.has(status) ? status : 'confirmado';

    try {
      await pgPool.query(
        `INSERT INTO public.jovens_eventos (
          admin_id, titulo, categoria, data_evento, horario, local,
          tema_pregador, descricao, valor_inscricao, status, destaque
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
        [
          adminId,
          tituloLimpo,
          catFinal,
          data_evento,
          (horario || '').trim() || null,
          (local || '').trim() || null,
          (tema_pregador || '').trim() || null,
          (descricao || '').trim() || null,
          parseDecimal(valor_inscricao),
          statusFinal,
          destaque === 'on' || destaque === '1'
        ]
      );
      res.redirect('/jovens?msg=' + encodeURIComponent(`Evento "${tituloLimpo}" adicionado à programação!`));
    } catch (err) {
      console.error('Erro ao criar evento de jovens:', err);
      res.redirect('/jovens?err=' + encodeURIComponent('Erro ao salvar evento.'));
    }
  });

  // Editar evento
  router.post('/eventos/:id/editar', requireLider, async (req, res) => {
    const adminId = getAdminId(req);
    const evId = parseInt(req.params.id, 10);
    const {
      titulo, categoria, data_evento, horario, local,
      tema_pregador, descricao, valor_inscricao, status, destaque
    } = req.body;

    const tituloLimpo = (titulo || '').trim();
    if (!Number.isFinite(evId) || !tituloLimpo || !data_evento) {
      return res.redirect('/jovens?err=' + encodeURIComponent('Dados inválidos para edição do evento.'));
    }

    const catFinal = CATEGORIAS_VALIDAS.has(categoria) ? categoria : 'culto_jovem';
    const statusFinal = STATUS_VALIDOS.has(status) ? status : 'confirmado';

    try {
      await pgPool.query(
        `UPDATE public.jovens_eventos
         SET titulo = $1, categoria = $2, data_evento = $3, horario = $4, local = $5,
             tema_pregador = $6, descricao = $7, valor_inscricao = $8, status = $9, destaque = $10
         WHERE id = $11 AND admin_id = $12`,
        [
          tituloLimpo,
          catFinal,
          data_evento,
          (horario || '').trim() || null,
          (local || '').trim() || null,
          (tema_pregador || '').trim() || null,
          (descricao || '').trim() || null,
          parseDecimal(valor_inscricao),
          statusFinal,
          destaque === 'on' || destaque === '1',
          evId,
          adminId
        ]
      );
      res.redirect('/jovens?msg=' + encodeURIComponent('Programação atualizada!'));
    } catch (err) {
      console.error('Erro ao atualizar evento de jovens:', err);
      res.redirect('/jovens?err=' + encodeURIComponent('Erro ao atualizar evento.'));
    }
  });

  // Excluir evento
  router.post('/eventos/:id/excluir', requireLider, async (req, res) => {
    const adminId = getAdminId(req);
    const evId = parseInt(req.params.id, 10);
    if (!Number.isFinite(evId)) return res.redirect('/jovens');

    try {
      await pgPool.query('DELETE FROM public.jovens_eventos WHERE id = $1 AND admin_id = $2', [evId, adminId]);
      res.redirect('/jovens?msg=' + encodeURIComponent('Evento removido da programação.'));
    } catch (err) {
      console.error('Erro ao excluir evento de jovens:', err);
      res.redirect('/jovens?err=' + encodeURIComponent('Erro ao excluir evento.'));
    }
  });

  // Confirmar presença (RSVP) ou check-in de participante
  router.post('/eventos/:id/presenca', async (req, res) => {
    const adminId = getAdminId(req);
    const evId = parseInt(req.params.id, 10);
    const status = ['confirmado', 'presente', 'ausente'].includes(req.body.status) ? req.body.status : 'confirmado';
    const isLider = permissoes.podeLiderarJovens(req);

    if (!Number.isFinite(evId)) return res.redirect('/jovens');

    try {
      const evRes = await pgPool.query('SELECT id FROM public.jovens_eventos WHERE id = $1 AND admin_id = $2', [evId, adminId]);
      if (evRes.rows.length === 0) return res.redirect('/jovens?err=' + encodeURIComponent('Evento não encontrado.'));

      let participanteId = parseInt(req.body.participante_id, 10);
      if (!isLider || !Number.isFinite(participanteId)) {
        const meu = await obterMeuParticipante(adminId, req);
        if (!meu) {
          return res.redirect('/jovens?err=' + encodeURIComponent('Seu usuário precisa estar inscrito em Participantes para confirmar presença.'));
        }
        participanteId = meu.id;
      } else {
        const pRes = await pgPool.query(
          'SELECT id FROM public.jovens_participantes WHERE id = $1 AND admin_id = $2',
          [participanteId, adminId]
        );
        if (pRes.rows.length === 0) {
          return res.redirect('/jovens?err=' + encodeURIComponent('Participante não encontrado.'));
        }
      }

      await pgPool.query(
        `INSERT INTO public.jovens_presencas (evento_id, participante_id, status, atualizado_em)
         VALUES ($1, $2, $3, NOW())
         ON CONFLICT (evento_id, participante_id)
         DO UPDATE SET status = EXCLUDED.status, atualizado_em = NOW()`,
        [evId, participanteId, status]
      );

      res.redirect('/jovens?msg=' + encodeURIComponent('Presença atualizada!'));
    } catch (err) {
      console.error('Erro ao registrar presença:', err);
      res.redirect('/jovens?err=' + encodeURIComponent('Erro ao atualizar presença.'));
    }
  });

  // =========================================================================
  // 2. LÍDERES & PARTICIPANTES (/jovens/equipe) — 100% PUXADO DE PUBLIC.MEMBROS
  // =========================================================================
  router.get('/equipe', async (req, res) => {
    const adminId = getAdminId(req);
    if (!adminId) return res.redirect('/');

    try {
      const [partRes, membrosRes] = await Promise.all([
        pgPool.query(
          `SELECT jp.*, m.nome, m.telefone, m.email, m.data_nascimento, m.foto, m.sexo
           FROM public.jovens_participantes jp
           JOIN public.membros m ON m.id = jp.membro_id
           WHERE jp.admin_id = $1
           ORDER BY
             CASE jp.papel
               WHEN 'lider_geral' THEN 1
               WHEN 'vice_lider' THEN 2
               WHEN 'coordenador' THEN 3
               ELSE 4
             END,
             LOWER(m.nome) ASC`,
          [adminId]
        ),
        pgPool.query(
          'SELECT id, nome, telefone, email, data_nascimento FROM public.membros WHERE admin_id = $1 ORDER BY LOWER(nome) ASC',
          [adminId]
        )
      ]);

      const idsInscritos = new Set(partRes.rows.map(p => Number(p.membro_id)));
      const membrosDisponiveis = membrosRes.rows.filter(m => !idsInscritos.has(Number(m.id)));
      const lideres = partRes.rows.filter(p => ['lider_geral', 'vice_lider', 'coordenador'].includes(p.papel));
      const participantes = partRes.rows.filter(p => p.papel === 'participante');

      res.render('jovens/equipe', {
        lideres,
        participantes,
        todosInscritos: partRes.rows,
        membrosDisponiveis,
        msg: req.query.msg || null,
        err: req.query.err || null
      });
    } catch (err) {
      console.error('Erro ao carregar líderes e participantes de jovens:', err);
      res.status(500).send('Erro ao carregar equipe de jovens.');
    }
  });

  // Inscrever membro da igreja como líder ou participante
  router.post('/equipe', requireLider, async (req, res) => {
    const adminId = getAdminId(req);
    const membroId = parseInt(req.body.membro_id, 10);
    const papel = PAPEIS_VALIDOS.has(req.body.papel) ? req.body.papel : 'participante';
    const areaAtuacao = (req.body.area_atuacao || '').trim() || null;
    const observacoes = (req.body.observacoes || '').trim() || null;

    if (!Number.isFinite(membroId)) {
      return res.redirect('/jovens/equipe?err=' + encodeURIComponent('Selecione um membro cadastrado na base da igreja.'));
    }

    try {
      const mRes = await pgPool.query(
        'SELECT id, nome FROM public.membros WHERE id = $1 AND admin_id = $2',
        [membroId, adminId]
      );
      if (mRes.rows.length === 0) {
        return res.redirect('/jovens/equipe?err=' + encodeURIComponent('Membro não encontrado na base da igreja. Cadastre-o primeiro em Membros.'));
      }

      const membro = mRes.rows[0];
      const dup = await pgPool.query(
        'SELECT id FROM public.jovens_participantes WHERE admin_id = $1 AND membro_id = $2',
        [adminId, membro.id]
      );
      if (dup.rows.length > 0) {
        return res.redirect('/jovens/equipe?err=' + encodeURIComponent(`${membro.nome} já está inscrito(a) no Ministério de Jovens.`));
      }

      await pgPool.query(
        `INSERT INTO public.jovens_participantes (admin_id, membro_id, papel, area_atuacao, observacoes, ativo)
         VALUES ($1, $2, $3, $4, $5, true)`,
        [adminId, membro.id, papel, areaAtuacao, observacoes]
      );

      // Sincroniza também na tabela membro_ministerios se existir um ministério "Jovens" ou "Juventude"
      const minJovens = await pgPool.query(
        `SELECT id FROM public.ministerios
         WHERE admin_id = $1 AND (LOWER(nome) LIKE '%joven%' OR LOWER(nome) LIKE '%juventud%')
         LIMIT 1`,
        [adminId]
      );
      if (minJovens.rows.length > 0) {
        await pgPool.query(
          'INSERT INTO public.membro_ministerios (membro_id, ministerio_id) VALUES ($1, $2) ON CONFLICT DO NOTHING',
          [membro.id, minJovens.rows[0].id]
        );
      }

      res.redirect('/jovens/equipe?msg=' + encodeURIComponent(`${membro.nome} adicionado(a) ao Ministério de Jovens!`));
    } catch (err) {
      console.error('Erro ao adicionar integrante aos jovens:', err);
      res.redirect('/jovens/equipe?err=' + encodeURIComponent('Erro ao adicionar integrante.'));
    }
  });

  // Atualizar papel / área / status de um integrante
  router.post('/equipe/:id/editar', requireLider, async (req, res) => {
    const adminId = getAdminId(req);
    const id = parseInt(req.params.id, 10);
    const papel = PAPEIS_VALIDOS.has(req.body.papel) ? req.body.papel : 'participante';
    const areaAtuacao = (req.body.area_atuacao || '').trim() || null;
    const observacoes = (req.body.observacoes || '').trim() || null;
    const ativo = req.body.ativo === 'false' || req.body.ativo === '0' ? false : true;

    if (!Number.isFinite(id)) return res.redirect('/jovens/equipe');

    try {
      await pgPool.query(
        `UPDATE public.jovens_participantes
         SET papel = $1, area_atuacao = $2, observacoes = $3, ativo = $4
         WHERE id = $5 AND admin_id = $6`,
        [papel, areaAtuacao, observacoes, ativo, id, adminId]
      );
      res.redirect('/jovens/equipe?msg=' + encodeURIComponent('Integrante atualizado!'));
    } catch (err) {
      console.error('Erro ao atualizar integrante:', err);
      res.redirect('/jovens/equipe?err=' + encodeURIComponent('Erro ao atualizar integrante.'));
    }
  });

  // Remover integrante do Ministério de Jovens
  router.post('/equipe/:id/remover', requireLider, async (req, res) => {
    const adminId = getAdminId(req);
    const id = parseInt(req.params.id, 10);
    if (!Number.isFinite(id)) return res.redirect('/jovens/equipe');

    try {
      const rowRes = await pgPool.query(
        'DELETE FROM public.jovens_participantes WHERE id = $1 AND admin_id = $2 RETURNING membro_id',
        [id, adminId]
      );
      if (rowRes.rows.length > 0) {
        const membroId = rowRes.rows[0].membro_id;
        await pgPool.query(
          `DELETE FROM public.membro_ministerios
           WHERE membro_id = $1
             AND ministerio_id IN (
               SELECT id FROM public.ministerios
               WHERE admin_id = $2 AND (LOWER(nome) LIKE '%joven%' OR LOWER(nome) LIKE '%juventud%')
             )`,
          [membroId, adminId]
        );
      }
      res.redirect('/jovens/equipe?msg=' + encodeURIComponent('Integrante removido do Ministério de Jovens.'));
    } catch (err) {
      console.error('Erro ao remover integrante:', err);
      res.redirect('/jovens/equipe?err=' + encodeURIComponent('Erro ao remover integrante.'));
    }
  });

  // =========================================================================
  // 3. DEVOCIONAL, DESAFIOS & MURAL DE ORAÇÃO (/jovens/comunidade)
  // =========================================================================
  router.get('/comunidade', async (req, res) => {
    const adminId = getAdminId(req);
    if (!adminId) return res.redirect('/');

    try {
      const [devRes, oracoesRes] = await Promise.all([
        pgPool.query(
          `SELECT * FROM public.jovens_devocionais
           WHERE admin_id = $1
           ORDER BY fixado DESC, criado_em DESC`,
          [adminId]
        ),
        pgPool.query(
          `SELECT * FROM public.jovens_oracoes
           WHERE admin_id = $1
           ORDER BY respondido ASC, criado_em DESC`,
          [adminId]
        )
      ]);

      res.render('jovens/comunidade', {
        devocionais: devRes.rows,
        oracoes: oracoesRes.rows,
        msg: req.query.msg || null,
        err: req.query.err || null
      });
    } catch (err) {
      console.error('Erro ao carregar comunidade de jovens:', err);
      res.status(500).send('Erro ao carregar devocionais e mural de oração.');
    }
  });

  // Publicar devocional / desafio da semana
  router.post('/devocionais', requireLider, async (req, res) => {
    const adminId = getAdminId(req);
    const { titulo, versiculo_ref, versiculo_texto, reflexao, desafio_semana, fixado } = req.body;
    const tituloLimpo = (titulo || '').trim();
    const reflexaoLimpa = (reflexao || '').trim();

    if (!tituloLimpo || !reflexaoLimpa) {
      return res.redirect('/jovens/comunidade?err=' + encodeURIComponent('Informe o título e a reflexão do devocional.'));
    }

    try {
      const fixar = fixado === 'on' || fixado === '1';
      if (fixar) {
        await pgPool.query('UPDATE public.jovens_devocionais SET fixado = false WHERE admin_id = $1', [adminId]);
      }

      await pgPool.query(
        `INSERT INTO public.jovens_devocionais (
          admin_id, titulo, versiculo_ref, versiculo_texto, reflexao, desafio_semana, autor, fixado
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [
          adminId,
          tituloLimpo,
          (versiculo_ref || '').trim() || null,
          (versiculo_texto || '').trim() || null,
          reflexaoLimpa,
          (desafio_semana || '').trim() || null,
          getNomeUsuario(req),
          fixar
        ]
      );
      res.redirect('/jovens/comunidade?msg=' + encodeURIComponent('Devocional publicado com sucesso!'));
    } catch (err) {
      console.error('Erro ao publicar devocional:', err);
      res.redirect('/jovens/comunidade?err=' + encodeURIComponent('Erro ao publicar devocional.'));
    }
  });

  // Fixar/desafixar devocional como tema em destaque
  router.post('/devocionais/:id/fixar', requireLider, async (req, res) => {
    const adminId = getAdminId(req);
    const id = parseInt(req.params.id, 10);
    if (!Number.isFinite(id)) return res.redirect('/jovens/comunidade');

    try {
      const cur = await pgPool.query('SELECT fixado FROM public.jovens_devocionais WHERE id = $1 AND admin_id = $2', [id, adminId]);
      if (cur.rows.length > 0) {
        const novoEstado = !cur.rows[0].fixado;
        if (novoEstado) {
          await pgPool.query('UPDATE public.jovens_devocionais SET fixado = false WHERE admin_id = $1', [adminId]);
        }
        await pgPool.query('UPDATE public.jovens_devocionais SET fixado = $1 WHERE id = $2 AND admin_id = $3', [novoEstado, id, adminId]);
      }
      res.redirect('/jovens/comunidade?msg=' + encodeURIComponent('Destaque atualizado!'));
    } catch (err) {
      console.error('Erro ao fixar devocional:', err);
      res.redirect('/jovens/comunidade?err=' + encodeURIComponent('Erro ao fixar devocional.'));
    }
  });

  // Excluir devocional
  router.post('/devocionais/:id/excluir', requireLider, async (req, res) => {
    const adminId = getAdminId(req);
    const id = parseInt(req.params.id, 10);
    if (!Number.isFinite(id)) return res.redirect('/jovens/comunidade');

    try {
      await pgPool.query('DELETE FROM public.jovens_devocionais WHERE id = $1 AND admin_id = $2', [id, adminId]);
      res.redirect('/jovens/comunidade?msg=' + encodeURIComponent('Devocional removido.'));
    } catch (err) {
      console.error('Erro ao excluir devocional:', err);
      res.redirect('/jovens/comunidade?err=' + encodeURIComponent('Erro ao excluir devocional.'));
    }
  });

  // Enviar pedido de oração no mural (qualquer jovem / líder / admin)
  router.post('/oracoes', async (req, res) => {
    const adminId = getAdminId(req);
    const pedido = (req.body.pedido || '').trim();
    const anonimo = req.body.anonimo === 'on' || req.body.anonimo === '1';

    if (!pedido) {
      return res.redirect('/jovens/comunidade?err=' + encodeURIComponent('Escreva o pedido de oração.'));
    }

    const membroId = (req.session.usuario && req.session.usuario.membro_id) || null;
    const autorNome = anonimo ? 'Pedido Anônimo' : getNomeUsuario(req);

    try {
      await pgPool.query(
        `INSERT INTO public.jovens_oracoes (admin_id, membro_id, autor_nome, anonimo, pedido)
         VALUES ($1, $2, $3, $4, $5)`,
        [adminId, membroId, autorNome, anonimo, pedido]
      );
      res.redirect('/jovens/comunidade?msg=' + encodeURIComponent('Pedido de oração adicionado ao mural!'));
    } catch (err) {
      console.error('Erro ao salvar pedido de oração:', err);
      res.redirect('/jovens/comunidade?err=' + encodeURIComponent('Erro ao salvar pedido de oração.'));
    }
  });

  // Botão "Estou orando" (+1)
  router.post('/oracoes/:id/orar', async (req, res) => {
    const adminId = getAdminId(req);
    const id = parseInt(req.params.id, 10);
    if (!Number.isFinite(id)) return res.status(400).json({ ok: false });

    try {
      const r = await pgPool.query(
        `UPDATE public.jovens_oracoes
         SET orando_count = orando_count + 1
         WHERE id = $1 AND admin_id = $2
         RETURNING orando_count`,
        [id, adminId]
      );
      if (req.headers.accept && req.headers.accept.includes('application/json')) {
        return res.json({ ok: true, count: r.rows[0] ? r.rows[0].orando_count : 0 });
      }
      res.redirect('/jovens/comunidade');
    } catch (err) {
      console.error('Erro ao registrar oração:', err);
      res.redirect('/jovens/comunidade');
    }
  });

  // Marcar oração como respondida / testemunho
  router.post('/oracoes/:id/respondido', requireLider, async (req, res) => {
    const adminId = getAdminId(req);
    const id = parseInt(req.params.id, 10);
    if (!Number.isFinite(id)) return res.redirect('/jovens/comunidade');

    try {
      await pgPool.query(
        'UPDATE public.jovens_oracoes SET respondido = NOT respondido WHERE id = $1 AND admin_id = $2',
        [id, adminId]
      );
      res.redirect('/jovens/comunidade?msg=' + encodeURIComponent('Status do pedido atualizado!'));
    } catch (err) {
      console.error('Erro ao atualizar oração:', err);
      res.redirect('/jovens/comunidade');
    }
  });

  // Excluir pedido de oração
  router.post('/oracoes/:id/excluir', requireLider, async (req, res) => {
    const adminId = getAdminId(req);
    const id = parseInt(req.params.id, 10);
    if (!Number.isFinite(id)) return res.redirect('/jovens/comunidade');

    try {
      await pgPool.query('DELETE FROM public.jovens_oracoes WHERE id = $1 AND admin_id = $2', [id, adminId]);
      res.redirect('/jovens/comunidade?msg=' + encodeURIComponent('Pedido removido do mural.'));
    } catch (err) {
      console.error('Erro ao excluir oração:', err);
      res.redirect('/jovens/comunidade');
    }
  });

  return router;
};
