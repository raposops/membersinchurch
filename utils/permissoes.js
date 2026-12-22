const CARGOS_DISPONIVEIS = [
  { key: 'pastores', label: 'Pastores', desc: 'Gestão de membros e usuários' },
  { key: 'pastoresaux', label: 'Pastores Auxiliares', desc: 'Apoio pastoral e acompanhamento' },
  { key: 'secretaria', label: 'Secretaria', desc: 'Acesso a Agenda e Avisos' },
  { key: 'diaconato', label: 'Diaconato', desc: 'Acesso a Agenda e Avisos' },
  { key: 'tesouraria', label: 'Tesouraria', desc: 'Acesso ao módulo Financeiro e relatórios' },
  { key: 'louvor', label: 'Líder de Louvor', desc: 'Gestão completa do Louvor, escalas e cifras' },
  { key: 'membro_louvor', label: 'Membro do Louvor', desc: 'Visualizar escalas e baixar cifras' },
  { key: 'jovens', label: 'Líder de Jovens', desc: 'Gestão do Ministério de Jovens, programação e equipe' },
  { key: 'membro_jovens', label: 'Membro dos Jovens', desc: 'Acesso à programação, devocionais e mural dos jovens' }
];

const CARGOS_VALIDOS = new Set(CARGOS_DISPONIVEIS.map(c => c.key));

const CARGO_LABELS = Object.fromEntries(CARGOS_DISPONIVEIS.map(c => [c.key, c.label]));

/**
 * Mapeia nomes de ministérios cadastrados na tabela `ministerios` para chaves de permissão
 * caso um membro esteja vinculado a múltiplos ministérios (ex: "Diaconia", "Secretaria", "Louvor", "Tesouraria").
 */
function mapearNomeMinisterioParaCargo(nomeMinisterio) {
  const n = String(nomeMinisterio || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();
  if (!n) return null;
  if (n.includes('tesour') || n.includes('financ')) return 'tesouraria';
  if (n.includes('secretar')) return 'secretaria';
  if (n.includes('diacon')) return 'diaconato';
  if (n.includes('louvor') || n.includes('music')) return 'membro_louvor';
  if (n.includes('joven') || n.includes('juventud') || n.includes('mocidad')) return 'membro_jovens';
  if (n.includes('pastor')) return 'pastoresaux';
  return null;
}

/**
 * Extrai e normaliza todos os cargos de um usuário (aceita `cargos` array, `cargo` string ou vírgulas).
 */
function normalizarCargos(input) {
  const set = new Set();
  const addRaw = (val) => {
    if (!val) return;
    if (Array.isArray(val)) {
      val.forEach(addRaw);
      return;
    }
    String(val)
      .split(',')
      .map(s => s.trim().toLowerCase())
      .filter(Boolean)
      .forEach(c => {
        if (CARGOS_VALIDOS.has(c)) set.add(c);
      });
  };

  if (input && typeof input === 'object' && !Array.isArray(input)) {
    addRaw(input.cargos);
    addRaw(input.cargo);
  } else {
    addRaw(input);
  }

  return Array.from(set);
}

/**
 * Retorna a lista efetiva de cargos da sessão (combinando cargos do usuário + ministérios vinculados).
 */
function getCargosSessao(req) {
  if (!req.session || !req.session.usuario) return [];
  const base = normalizarCargos(req.session.usuario);
  const extras = Array.isArray(req.session.usuario.cargosEfetivos)
    ? req.session.usuario.cargosEfetivos
    : [];
  return Array.from(new Set([...base, ...extras]));
}

function isAdminSessao(req) {
  return Boolean(req.session && req.session.adminId);
}

function temAlgumCargo(req, cargosPermitidos) {
  if (isAdminSessao(req)) return true;
  const userCargos = getCargosSessao(req);
  return cargosPermitidos.some(c => userCargos.includes(c));
}

function podeAcessarFinancas(req) {
  return temAlgumCargo(req, ['tesouraria']);
}

function podeAcessarAgendaAvisos(req) {
  return temAlgumCargo(req, ['secretaria', 'diaconato']);
}

function podeLiderarLouvor(req) {
  return temAlgumCargo(req, ['louvor']);
}

function podeAcessarLouvorSync(req) {
  return temAlgumCargo(req, ['louvor', 'membro_louvor']);
}

function podeLiderarJovens(req) {
  return temAlgumCargo(req, ['jovens']);
}

function podeAcessarJovens(req) {
  return temAlgumCargo(req, ['jovens', 'membro_jovens']);
}

function podeGerenciarMembros(req) {
  return temAlgumCargo(req, ['pastores', 'tesouraria']);
}

/**
 * Calcula e sincroniza os cargos efetivos do usuário logado consultando:
 * 1) `public.usuarios` (cargos selecionados no cadastro de usuário)
 * 2) `public.equipe_louvor` (se e-mail ativo na equipe de louvor -> inclui 'membro_louvor')
 * 3) `public.membros` + `public.membro_ministerios` (se o membro com mesmo e-mail participa de múltiplos ministérios -> acumula permissões)
 */
async function resolverCargosEfetivos(pgPool, req) {
  if (isAdminSessao(req)) return ['admin'];
  const usuario = req.session && req.session.usuario;
  if (!usuario) return [];

  const set = new Set(normalizarCargos(usuario));

  try {
    // 1. Atualiza cargos e membro_id direto de `usuarios` (reflete edições sem precisar relogar)
    if (usuario.id) {
      const uRes = await pgPool.query('SELECT cargo, cargos, membro_id FROM public.usuarios WHERE id = $1', [usuario.id]);
      if (uRes.rows.length > 0) {
        normalizarCargos(uRes.rows[0]).forEach(c => set.add(c));
        req.session.usuario.cargo = uRes.rows[0].cargo;
        req.session.usuario.cargos = normalizarCargos(uRes.rows[0]);
        if (uRes.rows[0].membro_id) req.session.usuario.membro_id = uRes.rows[0].membro_id;
      }
    }

    if (usuario.admin_id && (usuario.membro_id || usuario.email)) {
      const emailTrim = (usuario.email || '').trim();
      const membroId = req.session.usuario.membro_id || null;

      // 2. Verifica se está ativo na equipe de louvor (por membro_id ou e-mail)
      const eqRes = await pgPool.query(
        `SELECT 1 FROM public.equipe_louvor
         WHERE admin_id = $1 AND ativo = true
           AND (($2::int IS NOT NULL AND membro_id = $2::int) OR ($3 <> '' AND LOWER(email) = LOWER($3)))
         LIMIT 1`,
        [usuario.admin_id, membroId, emailTrim]
      );
      if (eqRes.rows.length > 0) set.add('membro_louvor');

      // 2b. Verifica se participa do Ministério de Jovens (e se tem papel de liderança)
      const jovRes = await pgPool.query(
        `SELECT jp.papel
         FROM public.jovens_participantes jp
         JOIN public.membros m ON m.id = jp.membro_id
         WHERE jp.admin_id = $1 AND jp.ativo = true
           AND (($2::int IS NOT NULL AND jp.membro_id = $2::int) OR ($3 <> '' AND LOWER(m.email) = LOWER($3)))
         LIMIT 1`,
        [usuario.admin_id, membroId, emailTrim]
      );
      if (jovRes.rows.length > 0) {
        set.add('membro_jovens');
        if (['lider_geral', 'vice_lider', 'coordenador'].includes(jovRes.rows[0].papel)) {
          set.add('jovens');
        }
      }

      // 3. Verifica TODOS os ministérios vinculados ao membro (por membro_id ou e-mail)
      const minRes = await pgPool.query(
        `SELECT DISTINCT min.nome
         FROM public.membros m
         LEFT JOIN public.membro_ministerios mm ON mm.membro_id = m.id
         JOIN public.ministerios min ON (min.id = mm.ministerio_id OR min.id = m.ministerio_id)
         WHERE m.admin_id = $1
           AND (($2::int IS NOT NULL AND m.id = $2::int) OR ($3 <> '' AND LOWER(m.email) = LOWER($3)))`,
        [usuario.admin_id, membroId, emailTrim]
      );
      for (const row of minRes.rows) {
        const mapped = mapearNomeMinisterioParaCargo(row.nome);
        if (mapped) set.add(mapped);
      }
    }
  } catch (err) {
    console.error('Erro ao resolver cargos efetivos:', err.message);
  }

  const efetivos = Array.from(set);
  req.session.usuario.cargosEfetivos = efetivos;
  return efetivos;
}

module.exports = {
  CARGOS_DISPONIVEIS,
  CARGO_LABELS,
  normalizarCargos,
  mapearNomeMinisterioParaCargo,
  getCargosSessao,
  isAdminSessao,
  temAlgumCargo,
  podeAcessarFinancas,
  podeAcessarAgendaAvisos,
  podeLiderarLouvor,
  podeAcessarLouvorSync,
  podeLiderarJovens,
  podeAcessarJovens,
  podeGerenciarMembros,
  resolverCargosEfetivos
};
