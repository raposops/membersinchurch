const express = require('express');
const permissoes = require('../utils/permissoes');

const router = express.Router();

const CATEGORIAS_AGENDA = [
  { key: 'Culto', label: 'Cultos', color: '#2563EB', bgSoft: '#EFF6FF', text: '#1D4ED8' },
  { key: 'Ministérios', label: 'Ministérios', color: '#4F46E5', bgSoft: '#EEF2FF', text: '#4338CA' },
  { key: 'Evento Especial', label: 'Especiais', color: '#10B981', bgSoft: '#ECFDF5', text: '#047857' },
  { key: 'Oração / Vigília', label: 'Oração / Vigília', color: '#D97706', bgSoft: '#FFFBEB', text: '#B45309' },
  { key: 'Reunião', label: 'Reuniões', color: '#334155', bgSoft: '#F1F5F9', text: '#334155' }
];

function getCategoriaMeta(cat) {
  const norm = String(cat || '').toLowerCase();
  if (norm.includes('minist') || norm.includes('joven') || norm.includes('louvor')) return CATEGORIAS_AGENDA[1];
  if (norm.includes('espec') || norm.includes('confer') || norm.includes('casai') || norm.includes('batism')) return CATEGORIAS_AGENDA[2];
  if (norm.includes('ora') || norm.includes('vig') || norm.includes('jejum')) return CATEGORIAS_AGENDA[3];
  if (norm.includes('reuni') || norm.includes('lider')) return CATEGORIAS_AGENDA[4];
  return CATEGORIAS_AGENDA[0];
}

function getAdminId(req) {
  return req.session.adminId || (req.session.usuario && req.session.usuario.admin_id) || null;
}

function requireAuth(req, res, next) {
  if (req.session.adminId || req.session.usuarioId) return next();
  if (req.path.startsWith('/api/')) return res.status(401).json({ error: 'Não autenticado' });
  return res.redirect('/login_usuario');
}

function requireAgendaAvisos(req, res, next) {
  if (permissoes.podeAcessarAgendaAvisos(req)) return next();
  if (req.path.startsWith('/api/') || req.is('application/json') || req.method === 'PUT' || req.method === 'DELETE') {
    return res.status(403).json({ error: 'Acesso restrito a Administradores, Secretaria e Diaconato.' });
  }
  return res.status(403).render('acesso_negado', {
    mensagem: 'O módulo de Agenda é exclusivo para Administradores, Secretaria e Diaconato.'
  });
}

function toIsoDate(d) {
  if (!d) return null;
  const dt = new Date(d);
  if (isNaN(dt.getTime())) return null;
  return dt.toISOString().split('T')[0];
}

function addDaysIso(isoStr, days) {
  const [y, m, d] = isoStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  return dt.toISOString().split('T')[0];
}

function formatIcsDate(isoDate, hora) {
  const cleanDate = isoDate.replace(/-/g, '');
  if (!hora) return cleanDate;
  const cleanTime = hora.replace(/[^0-9]/g, '').padEnd(4, '0').slice(0, 4) + '00';
  return `${cleanDate}T${cleanTime}`;
}

function escapeIcs(s) {
  return String(s || '').replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n');
}

module.exports = function createAgendaRouter(pgPool) {
  router.use((req, res, next) => {
    res.locals.CATEGORIAS_AGENDA = CATEGORIAS_AGENDA;
    next();
  });

  // Página principal da Agenda
  router.get('/agenda', requireAuth, requireAgendaAvisos, async (req, res) => {
    const adminId = getAdminId(req);
    if (!adminId) return res.redirect('/');

    try {
      const [eventosRes, batismosRes, setlistsRes] = await Promise.all([
        pgPool.query(
          'SELECT * FROM public.eventos WHERE admin_id = $1 ORDER BY data_inicio ASC, hora_inicio ASC NULLS LAST, id ASC',
          [adminId]
        ),
        pgPool.query(
          "SELECT id, nome, data_batismo, local_batismo, status FROM public.batismos WHERE admin_id = $1 AND COALESCE(status, 'agendado') <> 'cancelado' ORDER BY data_batismo ASC",
          [adminId]
        ),
        pgPool.query(
          'SELECT id, titulo_culto, data_culto, horario_culto, data_ensaio FROM public.setlists WHERE admin_id = $1 ORDER BY data_culto ASC',
          [adminId]
        )
      ]);

      res.render('agenda', {
        eventos: eventosRes.rows,
        batismosCount: batismosRes.rows.length,
        louvorCount: setlistsRes.rows.length
      });
    } catch (err) {
      console.error('Erro ao carregar agenda:', err);
      res.status(500).send('Erro ao carregar agenda.');
    }
  });

  // Feed JSON unificado para o FullCalendar + Timeline lateral
  router.get('/api/eventos', requireAuth, requireAgendaAvisos, async (req, res) => {
    const adminId = getAdminId(req);
    if (!adminId) return res.status(401).json({ error: 'Não autenticado' });

    const incluirBatismos = req.query.batismos !== '0';
    const incluirLouvor = req.query.louvor !== '0';
    const incluirAniversarios = req.query.aniversarios === '1';

    try {
      const [eventosRes, batismosRes, setlistsRes, membrosRes] = await Promise.all([
        pgPool.query(
          'SELECT * FROM public.eventos WHERE admin_id = $1 ORDER BY data_inicio ASC, hora_inicio ASC NULLS LAST',
          [adminId]
        ),
        incluirBatismos
          ? pgPool.query(
              "SELECT id, nome, data_batismo, local_batismo FROM public.batismos WHERE admin_id = $1 AND COALESCE(status, 'agendado') <> 'cancelado'",
              [adminId]
            )
          : Promise.resolve({ rows: [] }),
        incluirLouvor
          ? pgPool.query(
              'SELECT id, titulo_culto, data_culto, horario_culto, data_ensaio, tema_pregacao FROM public.setlists WHERE admin_id = $1',
              [adminId]
            )
          : Promise.resolve({ rows: [] }),
        incluirAniversarios
          ? pgPool.query(
              'SELECT id, nome, data_nascimento FROM public.membros WHERE admin_id = $1 AND data_nascimento IS NOT NULL',
              [adminId]
            )
          : Promise.resolve({ rows: [] })
      ]);

      const feed = [];

      // 1. Eventos da Agenda
      for (const ev of eventosRes.rows) {
        const startIso = toIsoDate(ev.data_inicio);
        if (!startIso) continue;
        const endIso = toIsoDate(ev.data_fim);
        const catMeta = getCategoriaMeta(ev.categoria);

        const startFull = ev.hora_inicio ? `${startIso}T${ev.hora_inicio}` : startIso;
        let endFull = null;
        if (endIso) {
          if (ev.hora_fim) {
            endFull = `${endIso}T${ev.hora_fim}`;
          } else if (endIso > startIso) {
            // FullCalendar trata end allDay como exclusivo
            endFull = addDaysIso(endIso, 1);
          }
        } else if (ev.hora_fim) {
          endFull = `${startIso}T${ev.hora_fim}`;
        }

        feed.push({
          id: String(ev.id),
          title: ev.titulo,
          start: startFull,
          end: endFull || undefined,
          allDay: !ev.hora_inicio,
          backgroundColor: catMeta.color,
          borderColor: catMeta.color,
          textColor: '#ffffff',
          extendedProps: {
            origem: 'evento',
            rawId: ev.id,
            data_inicio: startIso,
            data_fim: endIso || startIso,
            hora_inicio: ev.hora_inicio || '',
            hora_fim: ev.hora_fim || '',
            descricao: ev.descricao || '',
            local: ev.local || '',
            categoria: catMeta.key,
            responsavel: ev.responsavel || ''
          }
        });
      }

      // 2. Batismos integrados (somente leitura na agenda, abre /batismos)
      for (const b of batismosRes.rows) {
        const dIso = toIsoDate(b.data_batismo);
        if (!dIso) continue;
        feed.push({
          id: `batismo-${b.id}`,
          title: `Batismo: ${b.nome}`,
          start: dIso,
          allDay: true,
          backgroundColor: '#059669',
          borderColor: '#059669',
          textColor: '#ffffff',
          extendedProps: {
            origem: 'batismo',
            rawId: b.id,
            data_inicio: dIso,
            data_fim: dIso,
            hora_inicio: '',
            hora_fim: '',
            descricao: 'Batismo agendado no módulo de Batismos.',
            local: b.local_batismo || '',
            categoria: 'Evento Especial',
            responsavel: 'Batismos',
            linkExterno: `/batismos/${b.id}/certificado`
          }
        });
      }

      // 3. Cultos e Ensaios do Louvor integrados
      for (const s of setlistsRes.rows) {
        const dIso = toIsoDate(s.data_culto);
        if (dIso) {
          feed.push({
            id: `louvor-culto-${s.id}`,
            title: `Louvor: ${s.titulo_culto || 'Culto'}`,
            start: s.horario_culto ? `${dIso}T${s.horario_culto}` : dIso,
            allDay: !s.horario_culto,
            backgroundColor: '#4F46E5',
            borderColor: '#4F46E5',
            textColor: '#ffffff',
            extendedProps: {
              origem: 'louvor',
              rawId: s.id,
              data_inicio: dIso,
              data_fim: dIso,
              hora_inicio: s.horario_culto || '',
              hora_fim: '',
              descricao: s.tema_pregacao ? `Tema: ${s.tema_pregacao}` : 'Escala e setlist do Ministério de Louvor.',
              local: 'Templo',
              categoria: 'Ministérios',
              responsavel: 'Ministério de Louvor',
              linkExterno: `/louvor/setlist/${s.id}`
            }
          });
        }
        if (s.data_ensaio) {
          const de = new Date(s.data_ensaio);
          if (!isNaN(de.getTime())) {
            const ensIso = de.toISOString().split('T')[0];
            const pad = n => String(n).padStart(2, '0');
            const ensHora = `${pad(de.getHours())}:${pad(de.getMinutes())}`;
            feed.push({
              id: `louvor-ensaio-${s.id}`,
              title: `Ensaio: ${s.titulo_culto || 'Louvor'}`,
              start: `${ensIso}T${ensHora}`,
              allDay: false,
              backgroundColor: '#6366F1',
              borderColor: '#6366F1',
              textColor: '#ffffff',
              extendedProps: {
                origem: 'louvor',
                rawId: s.id,
                data_inicio: ensIso,
                data_fim: ensIso,
                hora_inicio: ensHora,
                hora_fim: '',
                descricao: 'Ensaio da equipe de louvor.',
                local: 'Templo',
                categoria: 'Ministérios',
                responsavel: 'Ministério de Louvor',
                linkExterno: `/louvor/setlist/${s.id}`
              }
            });
          }
        }
      }

      // 4. Aniversariantes integrados (ano corrente)
      const anoAtual = new Date().getFullYear();
      for (const m of membrosRes.rows) {
        const dn = new Date(m.data_nascimento);
        if (isNaN(dn.getTime())) continue;
        const mes = String(dn.getUTCMonth() + 1).padStart(2, '0');
        const dia = String(dn.getUTCDate()).padStart(2, '0');
        const anivIso = `${anoAtual}-${mes}-${dia}`;
        feed.push({
          id: `aniv-${m.id}`,
          title: `Aniversário: ${m.nome}`,
          start: anivIso,
          allDay: true,
          backgroundColor: '#EC4899',
          borderColor: '#EC4899',
          textColor: '#ffffff',
          extendedProps: {
            origem: 'aniversario',
            rawId: m.id,
            data_inicio: anivIso,
            data_fim: anivIso,
            hora_inicio: '',
            hora_fim: '',
            descricao: 'Aniversariante cadastrado em Membros.',
            local: '',
            categoria: 'Evento Especial',
            responsavel: 'Aniversariantes',
            linkExterno: '/aniversariantes'
          }
        });
      }

      res.json(feed);
    } catch (err) {
      console.error('Erro em /api/eventos:', err);
      res.status(500).json({ error: 'Erro ao carregar eventos' });
    }
  });

  // Páginas auxiliares legadas
  router.get('/eventos/novo', requireAuth, requireAgendaAvisos, (req, res) => {
    res.render('novo_evento');
  });

  router.get('/eventos/editar/:id', requireAuth, requireAgendaAvisos, async (req, res) => {
    const adminId = getAdminId(req);
    try {
      const result = await pgPool.query(
        'SELECT * FROM public.eventos WHERE id = $1 AND admin_id = $2',
        [req.params.id, adminId]
      );
      if (result.rows.length === 0) return res.status(404).send('Evento não encontrado.');
      res.render('editar_evento', { evento: result.rows[0] });
    } catch (err) {
      console.error('Erro ao buscar evento:', err);
      res.status(500).send('Erro ao buscar evento.');
    }
  });

  // Criar evento (suporta JSON da Agenda + Form HTML + Recorrência semanal)
  router.post('/eventos', requireAuth, requireAgendaAvisos, async (req, res) => {
    const adminId = getAdminId(req);
    const {
      titulo,
      descricao,
      local,
      data_inicio,
      data_fim,
      hora_inicio,
      hora_fim,
      categoria,
      responsavel,
      repetir_semanas
    } = req.body;

    if (!titulo || !data_inicio) {
      if (req.is('application/json')) return res.status(400).json({ error: 'Título e data de início são obrigatórios.' });
      return res.status(400).send('Título e data de início são obrigatórios.');
    }

    const baseInicio = String(data_inicio).split('T')[0];
    const baseFim = data_fim ? String(data_fim).split('T')[0] : baseInicio;
    const hInicio = hora_inicio || (String(data_inicio).includes('T') ? String(data_inicio).split('T')[1].slice(0, 5) : null);
    const hFim = hora_fim || (data_fim && String(data_fim).includes('T') ? String(data_fim).split('T')[1].slice(0, 5) : null);
    const catFinal = (categoria || 'Culto').trim();
    const semanas = Math.min(12, Math.max(1, parseInt(repetir_semanas, 10) || 1));

    // Diferença em dias entre data_inicio e data_fim
    const diffDias = Math.max(
      0,
      Math.round((new Date(baseFim + 'T00:00:00Z') - new Date(baseInicio + 'T00:00:00Z')) / 86400000)
    );

    try {
      const criados = [];
      for (let i = 0; i < semanas; i++) {
        const dIni = addDaysIso(baseInicio, i * 7);
        const dFim = addDaysIso(dIni, diffDias);
        const r = await pgPool.query(
          `INSERT INTO public.eventos
            (admin_id, titulo, descricao, local, data_inicio, data_fim, hora_inicio, hora_fim, categoria, responsavel)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
           RETURNING *`,
          [
            adminId,
            titulo.trim(),
            (descricao || '').trim() || null,
            (local || '').trim() || null,
            dIni,
            dFim,
            hInicio || null,
            hFim || null,
            catFinal,
            (responsavel || '').trim() || null
          ]
        );
        criados.push(r.rows[0]);
      }

      if (req.is('application/json')) {
        return res.status(201).json({ ok: true, count: criados.length, evento: criados[0] });
      }
      res.redirect('/agenda');
    } catch (err) {
      console.error('Erro ao salvar evento:', err);
      if (req.is('application/json')) return res.status(500).json({ error: 'Erro ao salvar evento.' });
      res.status(500).send('Erro ao salvar evento.');
    }
  });

  // Atualizar evento (REST PUT)
  router.put('/eventos/:id', requireAuth, requireAgendaAvisos, async (req, res) => {
    const adminId = getAdminId(req);
    const { titulo, data_inicio, data_fim, hora_inicio, hora_fim, descricao, local, categoria, responsavel } = req.body;

    if (!titulo || !data_inicio) {
      return res.status(400).json({ error: 'Título e data de início são obrigatórios.' });
    }

    try {
      const r = await pgPool.query(
        `UPDATE public.eventos
         SET titulo = $1, data_inicio = $2, data_fim = $3, hora_inicio = $4, hora_fim = $5,
             descricao = $6, local = $7, categoria = $8, responsavel = $9
         WHERE id = $10 AND admin_id = $11
         RETURNING *`,
        [
          titulo.trim(),
          data_inicio,
          data_fim || data_inicio,
          (hora_inicio || '').trim() || null,
          (hora_fim || '').trim() || null,
          (descricao || '').trim() || null,
          (local || '').trim() || null,
          (categoria || 'Culto').trim(),
          (responsavel || '').trim() || null,
          req.params.id,
          adminId
        ]
      );

      if (r.rowCount === 0) return res.status(404).json({ error: 'Evento não encontrado.' });
      res.json({ ok: true, evento: r.rows[0] });
    } catch (err) {
      console.error('Erro ao atualizar evento:', err);
      res.status(500).json({ error: 'Erro ao atualizar evento.' });
    }
  });

  // Atualizar evento (Form POST legado)
  router.post('/eventos/editar/:id', requireAuth, requireAgendaAvisos, async (req, res) => {
    const adminId = getAdminId(req);
    const { titulo, descricao, local, data_inicio, data_fim, hora_inicio, hora_fim, categoria, responsavel } = req.body;
    try {
      await pgPool.query(
        `UPDATE public.eventos
         SET titulo = $1, descricao = $2, local = $3, data_inicio = $4, data_fim = $5,
             hora_inicio = COALESCE($6, hora_inicio), hora_fim = COALESCE($7, hora_fim),
             categoria = COALESCE($8, categoria), responsavel = COALESCE($9, responsavel)
         WHERE id = $10 AND admin_id = $11`,
        [
          titulo,
          descricao || null,
          local || null,
          data_inicio,
          data_fim || data_inicio,
          hora_inicio || null,
          hora_fim || null,
          categoria || null,
          responsavel || null,
          req.params.id,
          adminId
        ]
      );
      res.redirect('/agenda');
    } catch (err) {
      console.error('Erro ao atualizar evento:', err);
      res.status(500).send('Erro ao atualizar evento.');
    }
  });

  // Excluir evento (REST DELETE + Form POST)
  router.delete('/eventos/:id', requireAuth, requireAgendaAvisos, async (req, res) => {
    const adminId = getAdminId(req);
    try {
      const r = await pgPool.query(
        'DELETE FROM public.eventos WHERE id = $1 AND admin_id = $2',
        [req.params.id, adminId]
      );
      if (r.rowCount === 0) return res.status(404).json({ error: 'Evento não encontrado.' });
      res.json({ ok: true, message: 'Evento excluído com sucesso.' });
    } catch (err) {
      console.error('Erro ao excluir evento:', err);
      res.status(500).json({ error: 'Erro ao excluir evento.' });
    }
  });

  router.post('/eventos/excluir/:id', requireAuth, requireAgendaAvisos, async (req, res) => {
    const adminId = getAdminId(req);
    try {
      await pgPool.query('DELETE FROM public.eventos WHERE id = $1 AND admin_id = $2', [req.params.id, adminId]);
      res.redirect('/agenda');
    } catch (err) {
      console.error('Erro ao excluir evento:', err);
      res.status(500).send('Erro ao excluir evento.');
    }
  });

  // Download .ics para salvar no Google Calendar / Apple Calendar / Outlook
  router.get('/eventos/:id/ics', requireAuth, requireAgendaAvisos, async (req, res) => {
    const adminId = getAdminId(req);
    try {
      const r = await pgPool.query(
        'SELECT * FROM public.eventos WHERE id = $1 AND admin_id = $2',
        [req.params.id, adminId]
      );
      if (r.rows.length === 0) return res.status(404).send('Evento não encontrado.');
      const ev = r.rows[0];
      const startIso = toIsoDate(ev.data_inicio);
      const endIso = toIsoDate(ev.data_fim) || startIso;

      const dtStart = ev.hora_inicio
        ? `DTSTART:${formatIcsDate(startIso, ev.hora_inicio)}`
        : `DTSTART;VALUE=DATE:${formatIcsDate(startIso)}`;
      const dtEnd = ev.hora_fim
        ? `DTEND:${formatIcsDate(endIso, ev.hora_fim)}`
        : (ev.hora_inicio
            ? `DTEND:${formatIcsDate(endIso, ev.hora_inicio)}`
            : `DTEND;VALUE=DATE:${formatIcsDate(addDaysIso(endIso, 1))}`);

      const ics = [
        'BEGIN:VCALENDAR',
        'VERSION:2.0',
        'PRODID:-//Members In Church//Agenda//PT-BR',
        'BEGIN:VEVENT',
        `UID:evento-${ev.id}@membersinchurch`,
        `SUMMARY:${escapeIcs(ev.titulo)}`,
        dtStart,
        dtEnd,
        ev.local ? `LOCATION:${escapeIcs(ev.local)}` : '',
        ev.descricao ? `DESCRIPTION:${escapeIcs(ev.descricao)}` : '',
        'END:VEVENT',
        'END:VCALENDAR'
      ].filter(Boolean).join('\r\n');

      const safeName = (ev.titulo || 'evento').replace(/[^a-zA-Z0-9_-]/g, '_');
      res.setHeader('Content-Type', 'text/calendar; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${safeName}.ics"`);
      res.send(ics);
    } catch (err) {
      console.error('Erro ao gerar ICS:', err);
      res.status(500).send('Erro ao gerar arquivo de calendário.');
    }
  });

  return router;
};
