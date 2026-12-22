
require('dotenv').config();
const express = require('express');
const session = require('express-session');
const pgSession = require('connect-pg-simple')(session);
const path = require('path');
const multer = require('multer');
const fs = require('fs');
const { Pool } = require('pg');
const app = express();
const cron = require('node-cron');
const bcrypt = require('bcryptjs');
const PDFDocument = require('pdfkit');
const moment = require('moment');
const crypto = require('crypto');
const bodyParser = require('body-parser');
const permissoes = require('./utils/permissoes');
const asaas = require('./utils/asaas');
const security = require('./utils/security');
const mailer = require('./utils/mailer');
const uploadsHelper = require('./utils/uploads');

app.disable('x-powered-by');
app.set('trust proxy', 1);
app.use(security.securityHeadersMiddleware);

const authRateLimiter = security.createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 20,
  message: 'Muitas tentativas seguidas. Aguarde alguns minutos e tente novamente.'
});







// Configuração do banco PostgreSQL (Supabase / local via .env)
const pgPool = process.env.DATABASE_URL
  ? new Pool({
      connectionString: process.env.DATABASE_URL,
      ssl: process.env.PGSSL === 'false' ? false : { rejectUnauthorized: false }
    })
  : new Pool({
      host: process.env.PGHOST || 'localhost',
      user: process.env.PGUSER || 'postgres',
      password: process.env.PGPASSWORD || '',
      database: process.env.PGDATABASE || 'membersinchurch',
      port: Number(process.env.PGPORT || 5432),
      ssl: process.env.PGSSL === 'true' ? { rejectUnauthorized: false } : false
    });


// Upload seguro de imagens (apenas JPG/PNG/WEBP até 5 MB)
const ALLOWED_IMAGE_EXTS = new Set(['.jpg', '.jpeg', '.png', '.webp']);
const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, path.join(__dirname, 'public', 'uploads')),
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname || '').toLowerCase();
    const safeExt = ALLOWED_IMAGE_EXTS.has(ext) ? ext : '.jpg';
    const safeField = String(file.fieldname || 'img').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 20) || 'img';
    cb(null, `${safeField}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}${safeExt}`);
  }
});

const upload = multer({
  storage,
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const ext = path.extname(file.originalname || '').toLowerCase();
    const mimeOk = typeof file.mimetype === 'string' && file.mimetype.startsWith('image/') && !file.mimetype.includes('svg');
    if (ALLOWED_IMAGE_EXTS.has(ext) && mimeOk) {
      return cb(null, true);
    }
    return cb(new Error('Formato de imagem não permitido. Envie apenas JPG, PNG ou WEBP (máx. 5 MB).'));
  }
});


// Configurações gerais
app.use(express.urlencoded({ extended: true }));
app.use(express.json());
app.use(express.static('public'));
app.use('/uploads', express.static('uploads'));
app.use('/uploads', express.static(path.join(__dirname, 'public/uploads')));
app.use('/uploads', uploadsHelper.criarMiddlewareServirUploads(pgPool));
app.use(bodyParser.urlencoded({ extended: true }));






app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));
  
app.use(session({
  store: new pgSession({
    pool: pgPool,
    tableName: 'user_sessions',
    schemaName: 'public',
    createTableIfMissing: false,
    pruneSessionInterval: 60 * 15
  }),
  secret: security.getSessionSecret(),
  resave: false,
  saveUninitialized: false,
  cookie: {
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production',
    maxAge: 1000 * 60 * 60 * 12
  }
}));

app.use(async (req, res, next) => {
  res.locals.isAdmin = req.session && req.session.adminId ? true : false;
  res.locals.nomeUsuario = (req.session && (req.session.adminNome || (req.session.usuario && req.session.usuario.nome))) || 'Administrador';
  res.locals.CARGOS_DISPONIVEIS = permissoes.CARGOS_DISPONIVEIS;
  res.locals.CARGO_LABELS = permissoes.CARGO_LABELS;

  const tenantAdminId = req.session && (req.session.adminId || (req.session.usuario && req.session.usuario.admin_id));
  if (tenantAdminId && !req.session.igrejaLoaded) {
    try {
      const r = await pgPool.query(
        'SELECT nome_igreja, igreja_tipo, igreja_logo FROM public.admins WHERE id = $1',
        [tenantAdminId]
      );
      const row = r.rows[0] || {};
      req.session.nomeIgreja = row.nome_igreja || 'Sua Igreja';
      req.session.igrejaTipo = row.igreja_tipo || 'sede';
      req.session.igrejaLogo = row.igreja_logo || null;
      req.session.igrejaLoaded = true;
    } catch (e) {
      // Mantém fallback silencioso caso falhe consulta auxiliar
    }
  }

  res.locals.nomeIgreja = (req.session && req.session.nomeIgreja) || 'Sua Igreja';
  res.locals.igrejaTipo = (req.session && req.session.igrejaTipo) || null;
  res.locals.igrejaLogo = (req.session && req.session.igrejaLogo) || null;

  // Resolve e combina TODOS os ministérios/cargos do usuário (usuarios.cargos + equipe_louvor + membro_ministerios)
  const cargosEfetivos = await permissoes.resolverCargosEfetivos(pgPool, req);
  res.locals.cargosUsuario = cargosEfetivos;
  res.locals.cargoUsuario = cargosEfetivos[0] || null;

  res.locals.podeAcessarLouvor = permissoes.podeAcessarLouvorSync(req);
  res.locals.podeAcessarJovens = permissoes.podeAcessarJovens(req);
  res.locals.podeAcessarFinancas = permissoes.podeAcessarFinancas(req);
  res.locals.podeAcessarAgendaAvisos = permissoes.podeAcessarAgendaAvisos(req);
  res.locals.podeGerenciarMembros = permissoes.podeGerenciarMembros(req);

  // Avalia status do Trial (14 dias) / Assinatura Asaas da igreja
  res.locals.assinaturaStatus = null;
  if (tenantAdminId) {
    try {
      const subRes = await pgPool.query(
        `SELECT assinatura_status, assinatura_ciclo, trial_inicio, trial_fim,
                assinatura_proxima_cobranca, assinatura_ativa_ate
         FROM public.admins WHERE id = $1`,
        [tenantAdminId]
      );
      if (subRes.rows.length > 0) {
        const subStatus = asaas.avaliarStatusAssinatura(subRes.rows[0]);
        res.locals.assinaturaStatus = subStatus;

        const caminho = req.path || '/';
        const rotasLiberadas =
          caminho === '/' ||
          caminho === '/login' ||
          caminho === '/login_usuario' ||
          caminho === '/logout' ||
          caminho === '/cadastro-igreja' ||
          caminho === '/esqueci-senha' ||
          caminho.startsWith('/nova-senha') ||
          caminho.startsWith('/assinatura') ||
          caminho.startsWith('/webhooks/asaas');

        if (subStatus.bloqueado && !rotasLiberadas) {
          return res.redirect('/assinatura');
        }
      }
    } catch (eSub) {
      console.error('Erro ao verificar status de assinatura:', eSub.message);
    }
  }

  next();
});

function verificarAdmin(req, res, next) {
  if (req.session.adminId) {
    return next();
  } else {
    return res.redirect('/');
  }
}


function obterAdminId(req) {
  if (req.session && req.session.adminId) {
    return req.session.adminId;
  } else if (req.session && req.session.usuarioAdminId) {
    return req.session.usuarioAdminId;
  }
  return null;
}

function verificarCargo(cargosPermitidos) {
  return (req, res, next) => {
    if (req.session.adminId) return next();
    if (!req.session.usuario) {
      return res.redirect('/login_usuario');
    }

    if (permissoes.temAlgumCargo(req, cargosPermitidos)) {
      return next();
    }

    return res.status(403).render('acesso_negado', {
      mensagem: 'Você não tem permissão para acessar esta área. Consulte o administrador da igreja.'
    });
  };
}


function verificarAutenticacao(req, res, next) {
  if (req.session.adminId || req.session.usuarioId) {
    return next();
  } else {
    res.redirect('/login_usuario');
  }
}

function verificarUsuarioAutenticado(req, res, next) {
  if (req.session && req.session.usuarioId) {
    next();
  } else {
    res.redirect('/login_usuario');
  }
}



function verificarQualquerAutenticado(req, res, next) {
  if (req.session.adminId || req.session.usuarioId) {
    next();
  } else {
    res.redirect('/login');
  }
}

app.get('/', (req, res) => {
  res.render('login', { error: null });
});
app.get('/login_usuario', (req, res) => {
  res.render('login_usuario', { error: null });
});



// Login do admin

app.post('/login', authRateLimiter, async (req, res) => {
  

  const email = req.body.email.trim();
  const senha = req.body.senha.trim();

  try {
    const result = await pgPool.query(
      'SELECT * FROM admins WHERE email = $1',
      [email]
    );

    if (result.rows.length > 0) {
      const admin = result.rows[0];

      const match = await bcrypt.compare(senha, admin.senha);
      if (match) {
        req.session.adminId = admin.id;
        req.session.adminNome = admin.nome;
        req.session.nomeIgreja = admin.nome_igreja || 'Sua Igreja';
        req.session.igrejaTipo = admin.igreja_tipo || 'sede';
        req.session.igrejaLogo = admin.igreja_logo || null;
        req.session.igrejaLoaded = true;
        return res.redirect('/dashboard');
      }
    }

    res.render('login', { error: 'Credenciais inválidas' });
  } catch (err) {
    console.error('Erro ao conectar com o PostgreSQL:', err);
    res.render('login', { error: 'Erro interno no servidor' });
  }
});

app.post('/login_usuario', authRateLimiter, async (req, res) => {
  const email = req.body.email.trim();
  const senha = req.body.senha.trim();

  try {
    const result = await pgPool.query(
      'SELECT * FROM usuarios WHERE email = $1',
      [email]
    );

    if (result.rows.length === 0) {
      return res.render('login_usuario', { error: 'Usuário não encontrado' });
    }

    const usuario = result.rows[0];

    const match = await bcrypt.compare(senha, usuario.senha);
    if (!match) {
      return res.render('login_usuario', { error: 'Senha incorreta' });
    }

    // ✅ Salvar dados importantes na sessão (incluindo múltiplos cargos/ministérios e membro_id)
    const cargosNorm = permissoes.normalizarCargos(usuario);
    req.session.usuarioId = usuario.id;
    req.session.usuario = {
      id: usuario.id,
      membro_id: usuario.membro_id || null,
      nome: usuario.nome,
      email: usuario.email,
      cargo: cargosNorm[0] || usuario.cargo || null,
      cargos: cargosNorm,
      igrejaId: usuario.nome_igreja,
      admin_id: usuario.admin_id
    };

    res.redirect('/dashboard'); // ou outro caminho que desejar

  } catch (err) {
    console.error('Erro ao fazer login de usuário:', err);
    res.render('login_usuario', { error: 'Erro interno no servidor' });
  }
});

app.get('/logout', verificarAutenticacao, (req, res) => {
  req.session.destroy(err => {
    if (err) {
      console.error('Erro ao destruir sessão:', err);
      return res.status(500).send('Erro ao sair.');
    }
    res.redirect('/login_usuario'); // ou /login_usuario se quiser ir pra login de usuário
  });
});



// Rota para exibir a lista de membros
app.get('/lista_membros', verificarAutenticacao, async (req, res) => {
 const adminId = req.session.adminId || (req.session.usuario && req.session.usuario.admin_id);

  if (!adminId) return res.redirect('/login');

  try {
    const result = await pgPool.query(`
      SELECT
        membros.*,
        COALESCE(
          (
            SELECT string_agg(DISTINCT min.nome, ', ' ORDER BY min.nome)
            FROM public.ministerios min
            LEFT JOIN public.membro_ministerios mm ON mm.ministerio_id = min.id AND mm.membro_id = membros.id
            WHERE mm.membro_id = membros.id OR min.id = membros.ministerio_id
          ),
          ''
        ) AS ministerio_nome
      FROM public.membros
      WHERE membros.admin_id = $1
      ORDER BY LOWER(membros.nome) ASC
    `, [adminId]);

    res.render('lista_membros', {
      membros: result.rows
    });
  } catch (err) {
    console.error('Erro ao buscar membros:', err);
    res.status(500).send('Erro ao buscar membros');
  }
});





// Módulo de Ministérios (inscrição exclusiva pela base de membros)
const ministeriosRouter = require('./routes/ministerios')(pgPool);
app.use('/ministerios', ministeriosRouter);

app.get('/cadastrar-ministerio', verificarAutenticacao, (req, res) => {
  res.redirect('/ministerios');
});



app.post('/lista_membros', verificarAutenticacao, verificarCargo(['pastores', 'tesouraria']), async (req, res) => {
    const adminId = req.session.adminId || (req.session.usuario && req.session.usuario.admin_id);

  const { nome, data_nascimento, sexo, telefone, email } = req.body;

  try {
    const query = `
      INSERT INTO membros (nome, data_nascimento, sexo, telefone, email, admin_id)
      VALUES ($1, $2, $3, $4, $5, $6)
    `;
    await pgPool.query(query, [nome, data_nascimento, sexo, telefone, email, adminId]);

    res.redirect('/lista_membros');
  } catch (err) {
    console.error('Erro ao cadastrar membro:', err);
    res.status(500).send('Erro ao cadastrar membro.');
  }
});

// Rota do dashboard - acessível tanto por administradores quanto usuários vinculados

app.get('/dashboard', verificarAutenticacao, async (req, res) => {
  const adminId = req.session.adminId || (req.session.usuario && req.session.usuario.admin_id);

  if (!adminId) {
    return res.status(403).send('Administrador não identificado.');
  }

  const nomeAdmin = req.session.adminNome || (req.session.usuario && req.session.usuario.nome) || 'Visitante';
 try {
    // Buscar nome da igreja
    const resultadoIgreja = await pgPool.query('SELECT nome_igreja FROM admins WHERE id = $1', [adminId]);
    const nomeIgreja = resultadoIgreja.rows[0]?.nome_igreja || 'Sua Igreja';

    // Buscar membros
    const resultadoMembros = await pgPool.query('SELECT * FROM membros WHERE admin_id = $1', [adminId]);
    const membros = resultadoMembros.rows;
    const totalMembros = membros.length;

    // Buscar lançamentos
    const resultadoLancamentos = await pgPool.query('SELECT * FROM lancamentos WHERE admin_id = $1', [adminId]);
    const lancamentos = resultadoLancamentos.rows;

    // Totais de entradas e saídas (case/accent-insensitive)
    const resultadoTotais = await pgPool.query(`
      SELECT 
        COALESCE(SUM(CASE WHEN LOWER(tipo) = 'entrada' THEN valor ELSE 0 END), 0) AS total_entradas,
        COALESCE(SUM(CASE WHEN LOWER(tipo) IN ('saida', 'saída') THEN valor ELSE 0 END), 0) AS total_saidas
      FROM lancamentos
      WHERE admin_id = $1
    `, [adminId]);

    const entradas = parseFloat(resultadoTotais.rows[0].total_entradas) || 0;
    const saidas = parseFloat(resultadoTotais.rows[0].total_saidas) || 0;
    const total = entradas - saidas;

    // Indicadores extras (visitantes, avisos pendentes e eventos)
    const [resVisitantes, resAvisos, resEventos] = await Promise.all([
      pgPool.query('SELECT COUNT(*) AS total FROM visitantes WHERE admin_id = $1', [adminId]),
      pgPool.query('SELECT COUNT(*) AS total FROM avisos WHERE admin_id = $1 AND COALESCE(concluido, false) = false', [adminId]),
      pgPool.query('SELECT COUNT(*) AS total FROM eventos WHERE admin_id = $1', [adminId])
    ]);
    const totalVisitantes = parseInt(resVisitantes.rows[0]?.total, 10) || 0;
    const totalAvisosPendentes = parseInt(resAvisos.rows[0]?.total, 10) || 0;
    const totalEventos = parseInt(resEventos.rows[0]?.total, 10) || 0;

    // Membros por mês de nascimento
    const mesResult = await pgPool.query(`
      SELECT EXTRACT(MONTH FROM data_nascimento) AS mes, COUNT(*) 
      FROM membros 
      WHERE admin_id = $1
      GROUP BY mes ORDER BY mes
    `, [adminId]);

    const membrosPorMes = Array(12).fill(0);
    mesResult.rows.forEach(row => {
      membrosPorMes[parseInt(row.mes) - 1] = parseInt(row.count);
    });

    // Faixa etária
    const idadeResult = await pgPool.query(`
      SELECT 
        CASE
          WHEN idade <= 18 THEN '0-18'
          WHEN idade BETWEEN 19 AND 30 THEN '19-30'
          WHEN idade BETWEEN 31 AND 50 THEN '31-50'
          ELSE '51+'
        END AS faixa,
        COUNT(*) 
      FROM (
        SELECT DATE_PART('year', AGE(data_nascimento)) AS idade 
        FROM membros 
        WHERE admin_id = $1
      ) AS idades
      GROUP BY faixa
    `, [adminId]);

    const faixaEtaria = { '0-18': 0, '19-30': 0, '31-50': 0, '51+': 0 };
    idadeResult.rows.forEach(row => {
      faixaEtaria[row.faixa] = parseInt(row.count);
    });

    const faixaEtariaArray = [
      faixaEtaria['0-18'],
      faixaEtaria['19-30'],
      faixaEtaria['31-50'],
      faixaEtaria['51+']
    ];

    // Por sexo
    const sexoResult = await pgPool.query(`
      SELECT sexo, COUNT(*) 
      FROM membros 
      WHERE admin_id = $1
      GROUP BY sexo
    `, [adminId]);

    // Contagem por sexo (corrigida)
    const porSexo = await pgPool.query(`
      SELECT 
        SUM(CASE WHEN sexo = 'Masculino' THEN 1 ELSE 0 END) AS masculino,
        SUM(CASE WHEN sexo = 'Feminino' THEN 1 ELSE 0 END) AS feminino
      FROM membros
      WHERE admin_id = $1
    `, [adminId]);

      console.log('porSexo:', porSexo.rows[0]);



    const ultimosMembros = [...membros]
      .sort((a, b) => (b.id || 0) - (a.id || 0))
      .slice(0, 5);
    const aniversariantesMes = membrosPorMes[new Date().getMonth()] || 0;

    // Renderiza a página com todos os dados
    res.render('dashboard', {
      nomeIgreja,
      membros,
      ultimosMembros,
      totalMembros,
      lancamentos,
      totalEntradas: entradas,
      totalSaidas: saidas,
      total: total.toFixed(2),
      totalSaldoNumero: total,
      totalVisitantes,
      totalAvisosPendentes,
      totalEventos,
      aniversariantesMes,
      membrosPorMes,
      faixaEtaria: faixaEtariaArray,
      nomeUsuario: nomeAdmin,
      porSexo: porSexo.rows[0],
      cargoUsuario: req.session.usuario?.cargo || 'admin'
    });

  } catch (err) {
    console.error('Erro ao carregar dashboard:', err);
    res.status(500).send('Erro interno no servidor');
  }
});


app.get('/financas', verificarAutenticacao, verificarCargo(['tesouraria']), async (req, res) => {
 const adminId = req.session.adminId || (req.session.usuario && req.session.usuario.admin_id);

  if (!adminId) {
    return res.status(403).send('Administrador não identificado.');
  }  

  const { dataInicio, dataFim } = req.query;

  try {
    let query = `SELECT * FROM lancamentos WHERE admin_id = $1`;
    const params = [adminId];

    if (dataInicio && dataFim) {
      query += ` AND data BETWEEN $2 AND $3 ORDER BY data DESC`;
      params.push(dataInicio, dataFim);
    } else {
      query += ` ORDER BY data DESC`;
    }

    const result = await pgPool.query(query, params);
    const lancamentos = result.rows;

    // Calcular totais
    let totalEntradas = 0;
    let totalSaidas = 0;

    lancamentos.forEach(l => {
      if (l.tipo.toLowerCase() === 'entrada') {
        totalEntradas += parseFloat(l.valor);
      } else if (l.tipo.toLowerCase() === 'saída' || l.tipo.toLowerCase() === 'saida') {
        totalSaidas += parseFloat(l.valor);
      }
    });

    const saldoAtual = totalEntradas - totalSaidas;

    res.render('financas', {
      lancamentos,
      totalEntradas,
      totalSaidas,
      saldoAtual
    });

  } catch (error) {
    console.error('Erro ao buscar lançamentos:', error);
    res.status(500).send('Erro ao carregar a página de finanças');
  }
});


app.post('/financas/lancamento', verificarAutenticacao, verificarCargo(['tesouraria']), async (req, res) => {
  const adminId = req.session.adminId || (req.session.usuario && req.session.usuario.admin_id);
  if (!adminId) {
    return res.status(401).send('Não autorizado');
  }

  const { tipo, valor, descricao, categoria, forma_pagamento, data } = req.body;

  try {
    await pgPool.query(
      `INSERT INTO public.lancamentos (admin_id, tipo, valor, descricao, categoria, forma_pagamento, data)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [adminId, tipo, valor, descricao || null, categoria, forma_pagamento || null, data]
    );

    res.redirect('/financas');
  } catch (err) {
    console.error('Erro ao inserir lançamento no PostgreSQL:', err);
    return res.status(500).send('Erro ao salvar lançamento');
  }
});


app.get('/financas/exportar/pdf', verificarAutenticacao, verificarCargo(['tesouraria']), async (req, res) => {
  const adminId = req.session.adminId || (req.session.usuario && req.session.usuario.admin_id);

  try {
    const { rows: lancamentos } = await pgPool.query(
      'SELECT * FROM lancamentos WHERE admin_id = $1 ORDER BY data DESC',
      [adminId]
    );

    const doc = new PDFDocument();
    res.setHeader('Content-Disposition', 'attachment; filename="relatorio_financeiro.pdf"');
    res.setHeader('Content-Type', 'application/pdf');

    doc.pipe(res);

    doc.fontSize(18).text('Relatório Financeiro', { align: 'center' });
    doc.moveDown();

    lancamentos.forEach(l => {
      const dataFormatada = moment(l.data).format('DD/MM/YYYY');
      const valorFormatado = typeof l.valor === 'number' ? l.valor.toFixed(2) : '0.00';

      doc
        .fontSize(12)
        .text(`Data: ${dataFormatada}`)
        .text(`Tipo: ${l.tipo}`)
        .text(`Categoria: ${l.categoria}`)
        .text(`Forma de Pagamento: ${l.forma_pagamento}`)
        .text(`Valor: R$ ${valorFormatado}`)
        .text(`Observação: ${l.descricao || '---'}`)
        .moveDown();
    });

    doc.end();

  } catch (err) {
    console.error('Erro ao gerar PDF financeiro:', err);
    res.status(500).send('Erro ao gerar relatório financeiro.');
  }
});




app.get("/exportar/csv", verificarAutenticacao, verificarCargo(['pastores', 'tesouraria']), async (req, res) => {
  const adminId = req.session.adminId || (req.session.usuario && req.session.usuario.admin_id);
  if (!adminId) return res.redirect('/');

  try {
    const { rows: membros } = await pgPool.query(
      "SELECT nome, email, data_nascimento, funcao, telefone, sexo FROM membros WHERE admin_id = $1 ORDER BY LOWER(nome) ASC",
      [adminId]
    );

    if (membros.length === 0) {
      return res.send("Nenhum membro encontrado para exportar.");
    }

    const csvCell = (val) => `"${String(val || '').replace(/"/g, '""')}"`;
    const header = "Nome,Email,Data de Nascimento,Função,Telefone,Sexo\n";

    const rows = membros.map(m => {
      const dataFormatada = m.data_nascimento ? new Date(m.data_nascimento).toLocaleDateString("pt-BR") : '';
      return [m.nome, m.email, dataFormatada, m.funcao, m.telefone, m.sexo].map(csvCell).join(",");
    }).join("\n");

    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", "attachment; filename=membros.csv");
    res.send(header + rows);
  } catch (error) {
    console.error("Erro ao gerar CSV:", error);
    res.status(500).send("Erro ao gerar CSV.");
  }
});


// Exportar PDF (gerado em stream na memória — nunca gravado em public/)
app.get('/exportar/pdf', verificarAutenticacao, verificarCargo(['pastores', 'tesouraria']), async (req, res) => {
  const adminId = req.session.adminId || (req.session.usuario && req.session.usuario.admin_id);
  if (!adminId) return res.redirect('/');

  try {
    const { rows } = await pgPool.query(
      'SELECT nome, sexo, data_nascimento, telefone, email, bairro, cidade FROM membros WHERE admin_id = $1 ORDER BY LOWER(nome) ASC',
      [adminId]
    );

    const doc = new PDFDocument({ margin: 40 });

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', 'attachment; filename=membros.pdf');

    doc.pipe(res);

    doc.fontSize(18).text('Relatório de Membros', { align: 'center' });
    doc.moveDown();

    rows.forEach(membro => {
      const dataFormatada = membro.data_nascimento ? new Date(membro.data_nascimento).toLocaleDateString('pt-BR') : 'Não informada';
      doc
        .fontSize(11)
        .text(`Nome: ${membro.nome}`)
        .text(`Sexo: ${membro.sexo || ''}`)
        .text(`Data de Nascimento: ${dataFormatada}`)
        .text(`Telefone: ${membro.telefone || ''}`)
        .text(`Email: ${membro.email || ''}`)
        .text(`Bairro: ${membro.bairro || ''}`)
        .text(`Cidade: ${membro.cidade || ''}`)
        .text('--------------------------');
    });

    doc.end();
  } catch (error) {
    console.error('Erro ao gerar PDF:', error);
    if (!res.headersSent) res.status(500).send('Erro ao gerar PDF.');
  }
});

//Rota para pagina cadastro de membros
app.get('/cadastro_membros', verificarAutenticacao, verificarCargo(['pastores', 'tesouraria']), async (req, res) => {
 const adminId = req.session.adminId || (req.session.usuario && req.session.usuario.admin_id);

  try {
    const resultado = await pgPool.query(
      'SELECT id, nome FROM ministerios WHERE admin_id = $1',
      [adminId]
    );

    res.render('cadastro_membros', {
      ministerios: resultado.rows,
      mensagem: null,
      valores: {} // para manter compatibilidade com o formulário
    });
  } catch (err) {
    console.error("Erro ao buscar ministérios:", err);
    res.render('cadastro_membros', {
      ministerios: [],
      mensagem: "Erro ao carregar ministérios",
      valores: {}
    });
  }
});
// Rota POST de cadastro de membro (protegida por cargo e validação de imagem)
app.post("/cadastro_membros", verificarAutenticacao, verificarCargo(['pastores', 'tesouraria']), upload.single("foto"), async (req, res) => {
  const adminId = req.session.adminId || (req.session.usuario && req.session.usuario.admin_id);
  if (!adminId) return res.redirect('/');

  const {
    nome,
    sexo,
    data_nascimento,
    telefone,
    email,
    capturedImage
  } = req.body;

  let caminhoFoto = null;

  if (req.file) {
    caminhoFoto = "/uploads/" + req.file.filename;
    await uploadsHelper.salvarArquivoDiscoNoBanco(pgPool, req.file.path, caminhoFoto, req.file.mimetype).catch(() => {});
  } else if (capturedImage) {
    const parsed = security.parseSafeBase64Image(capturedImage);
    if (parsed) {
      const nomeArquivo = `foto_${Date.now()}_${crypto.randomBytes(4).toString('hex')}.${parsed.ext}`;
      const caminhoFisico = path.join(__dirname, "public", "uploads", nomeArquivo);
      fs.writeFileSync(caminhoFisico, parsed.buffer);
      caminhoFoto = "/uploads/" + nomeArquivo;
      await uploadsHelper.salvarBufferNoBanco(pgPool, caminhoFoto, parsed.buffer).catch(() => {});
    }
  }

  try {
    await pgPool.query(
      "INSERT INTO membros (nome, ministerio_id, sexo, data_nascimento, telefone, email, foto, admin_id) VALUES ($1, NULL, $2, $3, $4, $5, $6, $7)",
      [(nome || '').trim(), sexo || null, data_nascimento || null, telefone || null, email || null, caminhoFoto, adminId]
    );
    res.redirect("/lista_membros");
  } catch (error) {
    console.error("Erro ao cadastrar membro:", error);
    res.status(500).send("Erro ao cadastrar membro.");
  }
});

async function carregarDadosTelaUsuarios(adminId) {
  const [usuariosRes, membrosRes] = await Promise.all([
    pgPool.query('SELECT * FROM public.usuarios WHERE admin_id = $1 ORDER BY id DESC', [adminId]),
    pgPool.query(
      'SELECT id, nome, email, telefone, data_nascimento FROM public.membros WHERE admin_id = $1 ORDER BY LOWER(nome) ASC',
      [adminId]
    )
  ]);
  return { usuarios: usuariosRes.rows, membros: membrosRes.rows };
}

app.get('/cadastro', verificarAutenticacao, verificarCargo(['pastores', 'tesouraria']), async (req, res) => {
  const adminId = req.session.adminId || (req.session.usuario && req.session.usuario.admin_id);
  if (!adminId) return res.redirect('/');

  try {
    const { usuarios, membros } = await carregarDadosTelaUsuarios(adminId);
    res.render('cadastro', {
      mensagem: null,
      usuarios,
      membros,
      usuarioParaEditar: null
    });
  } catch (erro) {
    console.error('Erro ao buscar usuários:', erro);
    res.render('cadastro', {
      mensagem: { tipo: 'danger', texto: 'Erro ao carregar usuários.' },
      usuarios: [],
      membros: [],
      usuarioParaEditar: null
    });
  }
});

app.post('/cadastro', verificarAutenticacao, verificarCargo(['pastores', 'tesouraria']), async (req, res) => {
  const { membro_id, email, telefone, data_nascimento, senha, cargo, cargos } = req.body;
  const adminId = req.session.adminId || (req.session.usuario && req.session.usuario.admin_id);
  const cargosNorm = permissoes.normalizarCargos(cargos || cargo);
  const membroIdNum = parseInt(membro_id, 10);

  if (!Number.isFinite(membroIdNum)) {
    const { usuarios, membros } = await carregarDadosTelaUsuarios(adminId);
    return res.render('cadastro', {
      mensagem: { tipo: 'danger', texto: 'Selecione um membro cadastrado da igreja para criar o acesso.' },
      usuarios,
      membros,
      usuarioParaEditar: null
    });
  }

  if (cargosNorm.length === 0) {
    const { usuarios, membros } = await carregarDadosTelaUsuarios(adminId);
    return res.render('cadastro', {
      mensagem: { tipo: 'danger', texto: 'Selecione ao menos um ministério / cargo para o membro.' },
      usuarios,
      membros,
      usuarioParaEditar: null
    });
  }

  try {
    const mRes = await pgPool.query(
      'SELECT id, nome, email, telefone, data_nascimento FROM public.membros WHERE id = $1 AND admin_id = $2',
      [membroIdNum, adminId]
    );
    if (mRes.rows.length === 0) {
      const { usuarios, membros } = await carregarDadosTelaUsuarios(adminId);
      return res.render('cadastro', {
        mensagem: { tipo: 'danger', texto: 'Membro não encontrado na base da igreja. Cadastre-o primeiro em Membros.' },
        usuarios,
        membros,
        usuarioParaEditar: null
      });
    }

    const membro = mRes.rows[0];
    const emailFinal = (email || membro.email || '').trim();
    const telefoneFinal = (telefone || membro.telefone || '').trim() || null;
    const dataNascFinal = data_nascimento || membro.data_nascimento || null;

    if (!emailFinal) {
      const { usuarios, membros } = await carregarDadosTelaUsuarios(adminId);
      return res.render('cadastro', {
        mensagem: { tipo: 'danger', texto: 'Informe o e-mail de login do membro.' },
        usuarios,
        membros,
        usuarioParaEditar: null
      });
    }

    const jaExiste = await pgPool.query(
      'SELECT id FROM public.usuarios WHERE admin_id = $1 AND (membro_id = $2 OR LOWER(email) = LOWER($3)) LIMIT 1',
      [adminId, membro.id, emailFinal]
    );
    if (jaExiste.rows.length > 0) {
      const { usuarios, membros } = await carregarDadosTelaUsuarios(adminId);
      return res.render('cadastro', {
        mensagem: { tipo: 'danger', texto: 'Este membro (ou e-mail) já possui acesso cadastrado. Use a opção Editar na tabela.' },
        usuarios,
        membros,
        usuarioParaEditar: null
      });
    }

    const salt = await bcrypt.genSalt(10);
    const senhaCriptografada = await bcrypt.hash(senha, salt);

    await pgPool.query(
      `INSERT INTO public.usuarios (membro_id, nome, email, telefone, data_nascimento, senha, cargo, cargos, admin_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [membro.id, membro.nome, emailFinal, telefoneFinal, dataNascFinal, senhaCriptografada, cargosNorm[0], cargosNorm, adminId]
    );

    const { usuarios, membros } = await carregarDadosTelaUsuarios(adminId);
    res.render('cadastro', {
      mensagem: { tipo: 'success', texto: `Acesso criado para o membro ${membro.nome}!` },
      usuarios,
      membros,
      usuarioParaEditar: null
    });
  } catch (error) {
    console.error('Erro no cadastro:', error);
    const erroTexto = error.code === '23505' ? 'Este e-mail já está cadastrado!' : 'Erro ao cadastrar usuário!';
    const { usuarios, membros } = await carregarDadosTelaUsuarios(adminId);
    res.render('cadastro', {
      mensagem: { tipo: 'danger', texto: erroTexto },
      usuarios,
      membros,
      usuarioParaEditar: null
    });
  }
});

app.get('/editar-usuario/:id', verificarAutenticacao, verificarCargo(['pastores', 'tesouraria']), async (req, res) => {
  const { id } = req.params;
  const adminId = req.session.adminId || (req.session.usuario && req.session.usuario.admin_id);

  try {
    const [usuario, dados] = await Promise.all([
      pgPool.query('SELECT * FROM public.usuarios WHERE id = $1 AND admin_id = $2', [id, adminId]),
      carregarDadosTelaUsuarios(adminId)
    ]);

    if (usuario.rows.length === 0) {
      return res.render('cadastro', {
        mensagem: { tipo: 'danger', texto: 'Usuário não encontrado.' },
        usuarios: dados.usuarios,
        membros: dados.membros,
        usuarioParaEditar: null
      });
    }

    res.render('cadastro', {
      mensagem: null,
      usuarios: dados.usuarios,
      membros: dados.membros,
      usuarioParaEditar: usuario.rows[0]
    });
  } catch (erro) {
    console.error('Erro ao carregar usuário:', erro);
    res.render('cadastro', {
      mensagem: { tipo: 'danger', texto: 'Erro ao carregar usuário.' },
      usuarios: [],
      membros: [],
      usuarioParaEditar: null
    });
  }
});

app.get('/excluir-usuario/:id', verificarAutenticacao, verificarCargo(['pastores', 'tesouraria']), async (req, res) => {
  const { id } = req.params;
  const adminId = req.session.adminId || (req.session.usuario && req.session.usuario.admin_id);

  try {
    await pgPool.query('DELETE FROM public.usuarios WHERE id = $1 AND admin_id = $2', [id, adminId]);
    res.redirect('/cadastro');
  } catch (erro) {
    console.error('Erro ao excluir usuário:', erro);
    res.redirect('/cadastro');
  }
});






//Rota protegida
app.get('/usuario/dashboard', verificarAutenticacao, (req, res) => {
    const adminId = req.session.adminId || req.session.usuarioAdminId;
    const usuarioId = req.session.usuarioId;


  pgPool.query('SELECT * FROM usuarios WHERE id = $1', [usuarioId], (err, usuario) => {
    if (err || !usuario) {
      return res.redirect('/usuario/login');
    }
    res.render('usuario_dashboard', { usuario });
  });
});

// Rotas legadas /usuarios redirecionam para o fluxo protegido /cadastro
app.get('/usuarios', verificarAutenticacao, verificarCargo(['pastores', 'tesouraria']), (req, res) => {
  return res.redirect('/cadastro');
});

app.post('/atualizar-usuario/:id', verificarAutenticacao, verificarCargo(['pastores', 'tesouraria']), async (req, res) => {
  const adminId = req.session.adminId || (req.session.usuario && req.session.usuario.admin_id);
  if (!adminId) return res.redirect('/');

  const usuarioId = req.params.id;
  const { nome, email, telefone, data_nascimento, senha, cargo, cargos } = req.body;
  const cargosNorm = permissoes.normalizarCargos(cargos || cargo);

  try {
    if (senha && senha.trim()) {
      const salt = await bcrypt.genSalt(10);
      const senhaHash = await bcrypt.hash(senha.trim(), salt);
      await pgPool.query(
        `UPDATE public.usuarios
         SET nome = $1, email = $2, telefone = $3, data_nascimento = $4, senha = $5, cargo = $6, cargos = $7
         WHERE id = $8 AND admin_id = $9`,
        [nome.trim(), email.trim(), telefone || null, data_nascimento || null, senhaHash, cargosNorm[0] || null, cargosNorm, usuarioId, adminId]
      );
    } else {
      await pgPool.query(
        `UPDATE public.usuarios
         SET nome = $1, email = $2, telefone = $3, data_nascimento = $4, cargo = $5, cargos = $6
         WHERE id = $7 AND admin_id = $8`,
        [nome.trim(), email.trim(), telefone || null, data_nascimento || null, cargosNorm[0] || null, cargosNorm, usuarioId, adminId]
      );
    }

    const dados = await carregarDadosTelaUsuarios(adminId);
    res.render('cadastro', {
      mensagem: { tipo: 'success', texto: 'Usuário atualizado com sucesso!' },
      usuarios: dados.usuarios,
      membros: dados.membros,
      usuarioParaEditar: null
    });
  } catch (erro) {
    console.error('Erro ao atualizar usuário:', erro);
    const dados = await carregarDadosTelaUsuarios(adminId);
    res.render('cadastro', {
      mensagem: { tipo: 'danger', texto: 'Erro ao atualizar usuário.' },
      usuarios: dados.usuarios,
      membros: dados.membros,
      usuarioParaEditar: null
    });
  }
});




const PORT = process.env.PORT || 3000;

app.listen(PORT, () => {
  console.log(`🚀 Servidor rodando na porta ${PORT}`);
});

// ⏰ Agendamento diário às 8h (envia apenas se SMTP estiver configurado no .env)
cron.schedule('0 8 * * *', async () => {
  if (!mailer.isMailConfigured()) return;

  const hoje = new Date();
  const amanha = new Date(hoje);
  amanha.setDate(hoje.getDate() + 1);
  const dataAlvo = amanha.toISOString().split('T')[0];

  try {
    const result = await pgPool.query(
      `SELECT e.*, a.email AS admin_email, a.nome_igreja
       FROM public.eventos e
       JOIN public.admins a ON a.id = e.admin_id
       WHERE e.data_inicio = $1 AND a.email IS NOT NULL`,
      [dataAlvo]
    );

    for (const evento of result.rows) {
      await enviarEmailNotificacao(evento);
    }
  } catch (err) {
    console.error('Erro ao buscar eventos para lembrete:', err);
  }
});

async function enviarEmailNotificacao(evento) {
  if (!mailer.isMailConfigured() || !evento.admin_email) return;

  try {
    await mailer.enviarEmail({
      fromName: evento.nome_igreja || 'Agenda da Igreja',
      to: evento.admin_email,
      subject: `Lembrete: Evento "${evento.titulo}" amanhã`,
      html: `
        <h3>Olá,</h3>
        <p>Você tem um evento agendado para amanhã:</p>
        <ul>
          <li><strong>Título:</strong> ${security.escapeHtml(evento.titulo)}</li>
          <li><strong>Descrição:</strong> ${security.escapeHtml(evento.descricao || '—')}</li>
          <li><strong>Local:</strong> ${security.escapeHtml(evento.local || '—')}</li>
          <li><strong>Data:</strong> ${security.escapeHtml(evento.data_inicio)}</li>
        </ul>
      `
    });
  } catch (error) {
    console.error('Erro ao enviar lembrete de evento:', error.message);
  }
} 

app.get("/aniversariantes/hoje", verificarAutenticacao, (req, res) => {
  if (!req.session.adminId) return res.redirect("/");

  const hoje = new Date();
  const dia = hoje.getDate();
  const mes = hoje.getMonth() + 1;

  pgPool.query(
    `SELECT * FROM membros 
     WHERE EXTRACT(DAY FROM data_nascimento) = $1 
     AND EXTRACT(MONTH FROM data_nascimento) = $2 
     AND admin_id = $3`,
    [dia, mes, req.session.adminId],
    (err, result) => {
      if (err) {
        console.error(err);
        return res.send("Erro ao buscar aniversariantes do dia.");
      }
      res.render("aniversariantes_hoje", { aniversariantesHoje: result.rows });
    }
  );
});





app.get('/aniversariantes', verificarAutenticacao, (req, res) => {
 const adminId = req.session.adminId || (req.session.usuario && req.session.usuario.admin_id);
  

  const hoje = new Date();
  const mesAtual = hoje.getMonth() + 1;
  const diaAtual = hoje.getDate();

  // Buscar aniversariantes do mês
  pgPool.query(
    `SELECT * FROM membros 
     WHERE EXTRACT(MONTH FROM data_nascimento) = $1 
     AND admin_id = $2`,
    [mesAtual, adminId],
    (err, mesResult) => {
      if (err) {
        console.error(err);
        return res.send('Erro ao buscar aniversariantes do mês');
      }

      // Buscar aniversariantes do dia
      pgPool.query(
        `SELECT * FROM membros 
         WHERE EXTRACT(MONTH FROM data_nascimento) = $1 
         AND EXTRACT(DAY FROM data_nascimento) = $2 
         AND admin_id = $3`,
        [mesAtual, diaAtual, adminId],
        (err2, hojeResult) => {
          if (err2) {
            console.error(err2);
            return res.send('Erro ao buscar aniversariantes do dia');
          }

          res.render('aniversariantes', {
            aniversariantesHoje: hojeResult.rows,
            aniversariantesMes: mesResult.rows
          });
        }
      );
    }
  );
});



app.get('/enviar-parabens/:id', verificarAutenticacao, async (req, res) => {
  const adminId = req.session.adminId || (req.session.usuario && req.session.usuario.admin_id);
  if (!adminId) return res.redirect('/');

  const membroId = req.params.id;

  try {
    const result = await pgPool.query(
      'SELECT m.*, a.nome_igreja FROM membros m JOIN admins a ON m.admin_id = a.id WHERE m.id = $1 AND m.admin_id = $2',
      [membroId, adminId]
    );

    if (result.rowCount === 0) {
      return res.status(404).send('Membro não encontrado.');
    }

    const membro = result.rows[0];
    if (!membro.email) {
      return res.status(400).send('Este membro não possui e-mail cadastrado.');
    }
    if (!mailer.isMailConfigured()) {
      return res.status(503).send('Serviço de e-mail (SMTP) não configurado no arquivo .env.');
    }

    const nomeIgreja = membro.nome_igreja || 'Sua Igreja';
    await mailer.enviarEmail({
      fromName: nomeIgreja,
      to: membro.email,
      subject: `Feliz Aniversário, ${membro.nome}!`,
      html: `
        <div style="font-family: Arial, sans-serif; background-color: #f4f4f4; padding: 20px;">
          <div style="background-color: #ffffff; padding: 20px; border-radius: 10px; max-width: 600px; margin: auto;">
            <h2 style="color: #2563eb; text-align: center;">Feliz Aniversário, ${security.escapeHtml(membro.nome)}!</h2>
            <p style="font-size: 16px; color: #333;">
              Que o Senhor continue abençoando sua vida com muita saúde, paz, amor e alegria.
            </p>
            <p style="font-size: 16px; color: #333;">
              Receba nossos parabéns e um forte abraço de todos nós da <strong>${security.escapeHtml(nomeIgreja)}</strong>!
            </p>
          </div>
        </div>
      `
    });

    res.render('enviar-parabens', { membro, nome: membro.nome, mensagem: 'E-mail enviado com sucesso!' });
  } catch (err) {
    console.error('Erro ao enviar parabéns:', err.message);
    res.status(500).send('Erro ao enviar o e-mail.');
  }
});



// Página de edição de membro (restrita a Admin, Pastores e Tesouraria)
app.get("/editar/:id", verificarAutenticacao, verificarCargo(['pastores', 'tesouraria']), async (req, res) => {
  const adminId = req.session.adminId || (req.session.usuario && req.session.usuario.admin_id);
  const membroId = req.params.id;

  try {
    // Buscar membro pertencente ao admin logado
    const { rows } = await pgPool.query(
      "SELECT * FROM membros WHERE id = $1 AND admin_id = $2",
      [membroId, adminId]
    );

    if (rows.length === 0) {
      return res.status(404).send("Membro não encontrado");
    }

    const membro = rows[0];

    // Buscar ministérios do admin + ministérios já vinculados ao membro
    const [ministeriosQuery, vinculosQuery] = await Promise.all([
      pgPool.query('SELECT * FROM public.ministerios WHERE admin_id = $1 ORDER BY LOWER(nome) ASC', [adminId]),
      pgPool.query('SELECT ministerio_id FROM public.membro_ministerios WHERE membro_id = $1', [membroId])
    ]);
    const ministerios = ministeriosQuery.rows;
    const ministeriosSelecionados = new Set(vinculosQuery.rows.map(r => Number(r.ministerio_id)));
    if (membro.ministerio_id) ministeriosSelecionados.add(Number(membro.ministerio_id));

    res.render('editar', {
      membro,
      ministerios,
      ministeriosSelecionados: Array.from(ministeriosSelecionados)
    });

  } catch (error) {
    console.error("Erro ao carregar dados para edição:", error);
    res.status(500).send("Erro ao carregar membro para edição.");
  }
});



// Rota POST /editar/:id (restrita por cargo, validação de imagem e ministérios da mesma igreja)
app.post('/editar/:id', verificarAutenticacao, verificarCargo(['pastores', 'tesouraria']), upload.single('foto'), async (req, res) => {
  const adminId = req.session.adminId || (req.session.usuario && req.session.usuario.admin_id);
  const id = req.params.id;

  const {
    nome,
    email,
    telefone,
    data_nascimento,
    sexo,
    ministerio_id,
    ministerios_ids,
    capturedImage
  } = req.body;

  const idsBrutos = Array.isArray(ministerios_ids)
    ? ministerios_ids
    : (ministerios_ids ? [ministerios_ids] : (ministerio_id ? [ministerio_id] : []));
  const ministeriosIdsCandidatos = [...new Set(idsBrutos.map(x => parseInt(x, 10)).filter(n => Number.isFinite(n)))];

  let fotoPath = null;

  if (capturedImage) {
    const parsed = security.parseSafeBase64Image(capturedImage);
    if (parsed) {
      const fileName = `foto_${Date.now()}_${crypto.randomBytes(4).toString('hex')}.${parsed.ext}`;
      const filePath = path.join(__dirname, 'public', 'uploads', fileName);
      fs.writeFileSync(filePath, parsed.buffer);
      fotoPath = `/uploads/${fileName}`;
      await uploadsHelper.salvarBufferNoBanco(pgPool, fotoPath, parsed.buffer).catch(() => {});
    }
  } else if (req.file) {
    fotoPath = `/uploads/${req.file.filename}`;
    await uploadsHelper.salvarArquivoDiscoNoBanco(pgPool, req.file.path, fotoPath, req.file.mimetype).catch(() => {});
  }

  try {
    const { rows } = await pgPool.query(
      'SELECT * FROM membros WHERE id = $1 AND admin_id = $2',
      [id, adminId]
    );

    const membro = rows[0];
    if (!membro) {
      return res.status(404).send('Membro não encontrado ou não pertence a esta igreja.');
    }

    // Garante que apenas ministérios pertencentes à mesma igreja sejam vinculados
    let ministeriosIdsValidos = [];
    if (ministeriosIdsCandidatos.length > 0) {
      const validMins = await pgPool.query(
        'SELECT id FROM public.ministerios WHERE id = ANY($1::int[]) AND admin_id = $2',
        [ministeriosIdsCandidatos, adminId]
      );
      ministeriosIdsValidos = validMins.rows.map(r => Number(r.id));
    }

    const updated = {
      nome: nome || membro.nome,
      email: email || membro.email,
      telefone: telefone || membro.telefone,
      data_nascimento: data_nascimento || membro.data_nascimento,
      sexo: sexo || membro.sexo,
      ministerio_id: ministeriosIdsValidos.length > 0 ? ministeriosIdsValidos[0] : null,
      foto: fotoPath || membro.foto
    };

    await pgPool.query(`
      UPDATE membros SET
        nome = $1,
        email = $2,
        telefone = $3,
        data_nascimento = $4,
        sexo = $5,
        ministerio_id = $6,
        foto = $7
      WHERE id = $8 AND admin_id = $9
    `, [
      updated.nome,
      updated.email,
      updated.telefone,
      updated.data_nascimento,
      updated.sexo,
      updated.ministerio_id,
      updated.foto,
      id,
      adminId
    ]);

    await pgPool.query('DELETE FROM public.membro_ministerios WHERE membro_id = $1', [id]);
    for (const minId of ministeriosIdsValidos) {
      await pgPool.query(
        'INSERT INTO public.membro_ministerios (membro_id, ministerio_id) VALUES ($1, $2) ON CONFLICT DO NOTHING',
        [id, minId]
      );
    }

    res.redirect('/lista_membros');
  } catch (error) {
    console.error('Erro ao atualizar membro:', error);
    res.status(500).send('Erro no servidor');
  }
});

app.post("/excluir/:id", verificarAutenticacao, verificarCargo(['pastores', 'tesouraria']), async (req, res) => {
  const adminId = req.session.adminId || (req.session.usuario && req.session.usuario.admin_id);

  try {
    // Exclui apenas membros que pertencem ao mesmo adminId da sessão
    await pgPool.query(
      "DELETE FROM membros WHERE id = $1 AND admin_id = $2",
      [req.params.id, adminId]
    );

    res.redirect("/lista_membros");
  } catch (err) {
    console.error("Erro ao excluir membro:", err);
    res.status(500).send("Erro ao excluir membro.");
  }
});
;


app.post("/enviar-parabens", verificarAutenticacao, async (req, res) => {
  if (!req.session.adminId) return res.redirect("/");
  if (!mailer.isMailConfigured()) {
    return res.status(503).send("Serviço de e-mail (SMTP) não configurado no arquivo .env.");
  }

  const { nome, email } = req.body;
  if (!email) return res.status(400).send("E-mail do destinatário não informado.");

  try {
    await mailer.enviarEmail({
      fromName: req.session.nomeIgreja || "Members In Church",
      to: email,
      subject: `Feliz Aniversário, ${nome}!`,
      html: `
        <div style="font-family: Arial, sans-serif; text-align: center; padding: 20px;">
          <h2 style="color: #2563eb;">Feliz Aniversário, ${security.escapeHtml(nome)}!</h2>
          <p style="font-size: 16px;">Que o Senhor continue te abençoando com saúde, alegria e muitos motivos para sorrir.</p>
          <p style="margin-top: 30px;">Com carinho,<br><strong>${security.escapeHtml(req.session.nomeIgreja || 'Members In Church')}</strong></p>
        </div>
      `
    });
    res.render("enviar-parabens", { nome, mensagem: "E-mail enviado com sucesso!" });
  } catch (error) {
    console.error("Erro ao enviar parabéns:", error.message);
    res.status(500).send("Erro ao enviar e-mail.");
  }
});

cron.schedule("0 8 * * *", async () => {
  if (!mailer.isMailConfigured()) return;

  const hoje = new Date();
  const dia = hoje.getDate();
  const mes = hoje.getMonth() + 1;

  try {
    const result = await pgPool.query(
      `SELECT m.nome, m.email, a.nome_igreja
       FROM public.membros m
       JOIN public.admins a ON a.id = m.admin_id
       WHERE EXTRACT(DAY FROM m.data_nascimento) = $1
         AND EXTRACT(MONTH FROM m.data_nascimento) = $2
         AND m.email IS NOT NULL AND trim(m.email) <> ''`,
      [dia, mes]
    );

    for (const { nome, email, nome_igreja } of result.rows) {
      try {
        await mailer.enviarEmail({
          fromName: nome_igreja || "Members In Church",
          to: email,
          subject: `Feliz Aniversário, ${nome}!`,
          html: `<p>Olá <strong>${security.escapeHtml(nome)}</strong>,</p>
                 <p>Desejamos a você um dia repleto de bênçãos e alegrias!</p>
                 <p>— ${security.escapeHtml(nome_igreja || 'Members In Church')}</p>`
        });
      } catch (eMail) {
        console.error(`Erro ao enviar parabéns automático:`, eMail.message);
      }
    }
  } catch (err) {
    console.error("Erro ao buscar aniversariantes no cron:", err.message);
  }
});

// Rota legada redirecionada para o fluxo seguro de criação de igreja (14 dias grátis)
app.get("/cadastro-admin", (req, res) => res.redirect("/cadastro-igreja"));

// Módulo completo de Agenda Unificada (rotas isoladas em routes/agenda.js)
const agendaRouter = require('./routes/agenda')(pgPool);
app.use('/', agendaRouter);



app.get('/visitantes', verificarAutenticacao, async (req, res) => {
  const adminId = req.session.adminId || (req.session.usuario && req.session.usuario.admin_id);

  try {
    const resultado = await pgPool.query(
      'SELECT * FROM visitantes WHERE admin_id = $1',
      [adminId]
    );
    const visitantes = resultado.rows;
    
    res.render('visitantes', { 
      visitantes: resultado.rows,
      cargoUsuario: req.session.usuario?.cargo || 'admin' // 👈 adiciona isso
     });
  } catch (err) {
    console.error('Erro ao buscar visitantes:', err);
    res.status(500).send('Erro ao carregar visitantes.');
  }
});


app.post('/visitantes/adicionar', verificarAutenticacao, async (req, res) => {
  const { nome, whatsapp, observacao, data_visita } = req.body;
  const adminId = req.session.adminId || (req.session.usuario && req.session.usuario.admin_id);

  try {
    await pgPool.query(
      `INSERT INTO visitantes (nome, whatsapp, observacao, data_visita, admin_id)
       VALUES ($1, $2, $3, $4, $5)`,
      [nome, whatsapp, observacao, data_visita, adminId]
    );
    res.redirect('/visitantes');
  } catch (err) {
    console.error('Erro ao adicionar visitante:', err);
    res.status(500).send('Erro ao cadastrar visitante.');
  }
});

app.post('/visitantes/excluir/:id', verificarAutenticacao, async (req, res) => {
  const id = req.params.id;
  const adminId = req.session.adminId || (req.session.usuario && req.session.usuario.admin_id);
  if (!adminId) return res.redirect('/');

  try {
    await pgPool.query('DELETE FROM public.visitantes WHERE id = $1 AND admin_id = $2', [id, adminId]);
    res.redirect('/visitantes');
  } catch (err) {
    console.error('Erro ao excluir visitante:', err);
    res.status(500).send('Erro ao excluir visitante.');
  }
});

// PATCH - Atualizar observação/status de contato do visitante (autenticado + isolado por igreja)
app.patch('/visitantes/:id/contato', verificarAutenticacao, async (req, res) => {
  const adminId = req.session.adminId || (req.session.usuario && req.session.usuario.admin_id);
  if (!adminId) return res.status(401).json({ error: 'Não autenticado.' });

  try {
    const { id } = req.params;
    const { observacao } = req.body;
    const result = await pgPool.query(
      'UPDATE public.visitantes SET observacao = $1 WHERE id = $2 AND admin_id = $3',
      [observacao || null, id, adminId]
    );
    if (result.rowCount === 0) return res.status(404).json({ error: 'Visitante não encontrado.' });
    res.sendStatus(200);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Erro ao atualizar' });
  }
});

app.put('/visitantes/:id/contato', verificarAutenticacao, async (req, res) => {
  const adminId = req.session.adminId || (req.session.usuario && req.session.usuario.admin_id);
  if (!adminId) return res.status(401).json({ error: 'Não autenticado.' });

  try {
    const result = await pgPool.query(
      'UPDATE public.visitantes SET observacao = $1 WHERE id = $2 AND admin_id = $3',
      ['Contato realizado', req.params.id, adminId]
    );
    if (result.rowCount === 0) return res.status(404).json({ error: 'Visitante não encontrado.' });
    res.json({ message: 'Contato marcado com sucesso!' });
  } catch (err) {
    console.error('Erro ao atualizar observacao:', err.message);
    res.status(500).json({ error: 'Erro ao marcar contato.' });
  }
});

// POST - Cadastrar novo visitante (JSON)
app.post('/visitantes', verificarAutenticacao, async (req, res) => {
  const adminId = req.session.adminId || (req.session.usuario && req.session.usuario.admin_id);
  if (!adminId) return res.status(401).json({ error: 'Não autenticado.' });

  try {
    const { nome, whatsapp, data_visita, observacao, observacoes } = req.body;
    if (!nome || !whatsapp) {
      return res.status(400).json({ error: 'Nome e WhatsApp são obrigatórios' });
    }

    const result = await pgPool.query(
      `INSERT INTO public.visitantes (nome, whatsapp, data_visita, observacao, admin_id)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id, nome, whatsapp, data_visita`,
      [
        nome.trim(),
        whatsapp.replace(/\D/g, ''),
        data_visita || new Date().toISOString().split('T')[0],
        observacao || observacoes || null,
        adminId
      ]
    );

    res.status(201).json({ success: 'Visitante cadastrado com sucesso', data: result.rows[0] });
  } catch (err) {
    console.error('Erro em POST /visitantes:', err);
    res.status(500).json({ error: 'Erro ao cadastrar visitante' });
  }
});

// Rota para editar visitante
app.post('/visitantes/editar/:id', verificarAutenticacao, async (req, res) => {
  const { id } = req.params;
  const { nome, whatsapp, observacao, data_visita } = req.body;
  const adminId = req.session.adminId || (req.session.usuario && req.session.usuario.admin_id);

  try {
    await pgPool.query(
      `UPDATE visitantes
       SET nome = $1, whatsapp = $2, observacao = $3, data_visita = $4
       WHERE id = $5 AND admin_id = $6`,
      [nome, whatsapp, observacao, data_visita, id, adminId]
    );

    res.redirect('/visitantes');
  } catch (err) {
    console.error('Erro ao editar visitante:', err);
    res.status(500).send('Erro ao editar visitante.');
  }
});




// Módulo completo de Batismos & Certificados (rotas isoladas em routes/batismos.js)
const batismosRouter = require('./routes/batismos')(pgPool);
app.use('/batismos', batismosRouter);
app.get('/certificado/:id', verificarAutenticacao, (req, res) => res.redirect(`/batismos/${req.params.id}/certificado`));





// Módulo completo de Avisos & Comunicados (rotas isoladas em routes/avisos.js)
const avisosRouter = require('./routes/avisos')(pgPool);
app.use('/avisos', avisosRouter);

// Módulo completo de Grupos Caseiros (rotas isoladas em routes/grupos.js)
const gruposRouter = require('./routes/grupos')(pgPool);
app.use('/grupos', gruposRouter);
app.get('/cadastrar_grupo', verificarAutenticacao, (req, res) => res.redirect('/grupos/novo'));

// Módulo completo de Louvor (rotas isoladas em routes/louvor.js)
const louvorRouter = require('./routes/louvor')(pgPool);
app.use('/louvor', louvorRouter);

// Módulo completo do Ministério de Jovens (rotas isoladas em routes/jovens.js)
const jovensRouter = require('./routes/jovens')(pgPool);
app.use('/jovens', jovensRouter);

// Módulo de Assinatura SaaS (Trial 14 dias + Asaas + Webhooks)
const assinaturaRouter = require('./routes/assinatura')(pgPool);
app.use('/', assinaturaRouter);

// Configurações / Dados da Igreja (exclusivo para Administrador)
app.get('/igreja/configuracoes', verificarAdmin, async (req, res) => {
  try {
    const result = await pgPool.query(
      `SELECT id, nome, email, nome_igreja, igreja_tipo, igreja_sede_nome, igreja_cnpj,
              igreja_telefone, igreja_email, igreja_site, igreja_pastor_titular,
              igreja_cep, igreja_endereco, igreja_numero, igreja_complemento,
              igreja_bairro, igreja_cidade, igreja_estado, igreja_logo
       FROM public.admins
       WHERE id = $1`,
      [req.session.adminId]
    );

    if (result.rows.length === 0) {
      return res.redirect('/dashboard');
    }

    res.render('igreja_configuracoes', {
      igreja: result.rows[0],
      msg: req.query.msg || null,
      err: req.query.err || null
    });
  } catch (err) {
    console.error('Erro ao carregar dados da igreja:', err);
    res.status(500).send('Erro ao carregar dados da igreja.');
  }
});

app.post('/igreja/configuracoes', verificarAdmin, upload.single('igreja_logo'), async (req, res) => {
  const adminId = req.session.adminId;
  const {
    nome_igreja,
    igreja_tipo,
    igreja_sede_nome,
    igreja_cnpj,
    igreja_telefone,
    igreja_email,
    igreja_site,
    igreja_pastor_titular,
    igreja_cep,
    igreja_endereco,
    igreja_numero,
    igreja_complemento,
    igreja_bairro,
    igreja_cidade,
    igreja_estado,
    remover_logo
  } = req.body;

  const tipoValido = igreja_tipo === 'filial' ? 'filial' : 'sede';
  const nomeLimpo = (nome_igreja || '').trim();

  if (!nomeLimpo) {
    return res.redirect('/igreja/configuracoes?err=' + encodeURIComponent('O nome da igreja é obrigatório.'));
  }

  try {
    const atualRes = await pgPool.query('SELECT igreja_logo FROM public.admins WHERE id = $1', [adminId]);
    let logoFinal = atualRes.rows[0]?.igreja_logo || null;

    if (remover_logo === '1') {
      logoFinal = null;
    }
    if (req.file) {
      logoFinal = `/uploads/${req.file.filename}`;
      await uploadsHelper.salvarArquivoDiscoNoBanco(pgPool, req.file.path, logoFinal, req.file.mimetype).catch(() => {});
    }

    await pgPool.query(
      `UPDATE public.admins
       SET nome_igreja = $1,
           igreja_tipo = $2,
           igreja_sede_nome = $3,
           igreja_cnpj = $4,
           igreja_telefone = $5,
           igreja_email = $6,
           igreja_site = $7,
           igreja_pastor_titular = $8,
           igreja_cep = $9,
           igreja_endereco = $10,
           igreja_numero = $11,
           igreja_complemento = $12,
           igreja_bairro = $13,
           igreja_cidade = $14,
           igreja_estado = $15,
           igreja_logo = $16
       WHERE id = $17`,
      [
        nomeLimpo,
        tipoValido,
        tipoValido === 'filial' ? ((igreja_sede_nome || '').trim() || null) : null,
        (igreja_cnpj || '').trim() || null,
        (igreja_telefone || '').trim() || null,
        (igreja_email || '').trim() || null,
        (igreja_site || '').trim() || null,
        (igreja_pastor_titular || '').trim() || null,
        (igreja_cep || '').trim() || null,
        (igreja_endereco || '').trim() || null,
        (igreja_numero || '').trim() || null,
        (igreja_complemento || '').trim() || null,
        (igreja_bairro || '').trim() || null,
        (igreja_cidade || '').trim() || null,
        (igreja_estado || '').trim() || null,
        logoFinal,
        adminId
      ]
    );

    // Atualiza sessão imediatamente para refletir na sidebar em todas as telas
    req.session.nomeIgreja = nomeLimpo;
    req.session.igrejaTipo = tipoValido;
    req.session.igrejaLogo = logoFinal;
    req.session.igrejaLoaded = true;

    res.redirect('/igreja/configuracoes?msg=' + encodeURIComponent('Dados da igreja salvos com sucesso!'));
  } catch (err) {
    console.error('Erro ao salvar dados da igreja:', err);
    res.redirect('/igreja/configuracoes?err=' + encodeURIComponent('Erro ao salvar dados da igreja.'));
  }
});


app.post('/esqueci-senha', authRateLimiter, async (req, res) => {
  const email = String(req.body.email || '').trim().toLowerCase();
  const msgGenerica = 'Se este e-mail estiver cadastrado, enviaremos um link para redefinição de senha em instantes.';

  if (!email) {
    return res.render('esqueci-senha', { error: 'Informe seu e-mail.', success: null });
  }

  if (!mailer.isMailConfigured()) {
    return res.render('esqueci-senha', {
      error: 'O envio de e-mail (SMTP) ainda não foi configurado no servidor.',
      success: null
    });
  }

  try {
    let tipoUsuario = null;
    const uRes = await pgPool.query('SELECT id FROM public.usuarios WHERE LOWER(email) = $1 LIMIT 1', [email]);
    if (uRes.rows.length > 0) {
      tipoUsuario = 'usuarios';
    } else {
      const aRes = await pgPool.query('SELECT id FROM public.admins WHERE LOWER(email) = $1 LIMIT 1', [email]);
      if (aRes.rows.length > 0) tipoUsuario = 'admins';
    }

    if (!tipoUsuario) {
      // Não revela se o e-mail existe (evita enumeração de usuários)
      return res.render('esqueci-senha', { success: msgGenerica, error: null });
    }

    const token = crypto.randomBytes(32).toString('hex');
    const expiresAt = new Date(Date.now() + 3600000); // 1 hora

    await pgPool.query('DELETE FROM public.password_tokens WHERE LOWER(email) = $1', [email]);
    await pgPool.query(
      'INSERT INTO public.password_tokens (email, token, expires_at, tipo_usuario) VALUES ($1, $2, $3, $4)',
      [email, token, expiresAt.toISOString(), tipoUsuario]
    );

    const baseUrl = (process.env.APP_URL || `${req.protocol}://${req.get('host')}`).replace(/\/+$/, '');
    const resetLink = `${baseUrl}/nova-senha/${token}`;

    await mailer.enviarEmail({
      fromName: 'Members In Church',
      to: email,
      subject: 'Recuperação de senha — Members In Church',
      html: `<p>Recebemos uma solicitação para redefinir sua senha.</p>
             <p><a href="${resetLink}">Clique aqui para criar uma nova senha</a> (válido por 1 hora).</p>
             <p>Se você não fez essa solicitação, ignore este e-mail.</p>`
    });

    return res.render('esqueci-senha', { success: msgGenerica, error: null });
  } catch (err) {
    console.error('Erro em /esqueci-senha:', err.message);
    return res.render('esqueci-senha', { error: 'Não foi possível processar sua solicitação agora.', success: null });
  }
});

app.get('/esqueci-senha', (req, res) => {
  res.render('esqueci-senha', { error: null, success: null });
});

app.get('/nova-senha/:token', async (req, res) => {
  const token = String(req.params.token || '').trim();
  if (!token) {
    return res.render('nova-senha', { token: null, error: 'Token inválido ou expirado.', success: null });
  }

  try {
    const result = await pgPool.query(
      'SELECT id FROM public.password_tokens WHERE token = $1 AND expires_at > NOW() LIMIT 1',
      [token]
    );
    if (result.rows.length === 0) {
      return res.render('nova-senha', { token: null, error: 'Token inválido ou expirado.', success: null });
    }
    res.render('nova-senha', { token, error: null, success: null });
  } catch (err) {
    console.error('Erro em GET /nova-senha:', err.message);
    res.render('nova-senha', { token: null, error: 'Token inválido ou expirado.', success: null });
  }
});

app.post('/nova-senha/:token', authRateLimiter, async (req, res) => {
  const token = String(req.params.token || '').trim();
  const novaSenha = String(req.body.senha || '');

  if (novaSenha.length < 6) {
    return res.render('nova-senha', {
      token,
      error: 'A nova senha deve ter pelo menos 6 caracteres.',
      success: null
    });
  }

  try {
    const tokenResult = await pgPool.query(
      'SELECT * FROM public.password_tokens WHERE token = $1 AND expires_at > NOW() LIMIT 1',
      [token]
    );

    if (tokenResult.rows.length === 0) {
      return res.render('nova-senha', {
        token: null,
        error: 'Token inválido ou expirado.',
        success: null
      });
    }

    const { email, tipo_usuario } = tokenResult.rows[0];
    const senhaHash = await bcrypt.hash(novaSenha, 10);

    if (tipo_usuario === 'admins') {
      await pgPool.query('UPDATE public.admins SET senha = $1 WHERE LOWER(email) = LOWER($2)', [senhaHash, email]);
    } else {
      await pgPool.query('UPDATE public.usuarios SET senha = $1 WHERE LOWER(email) = LOWER($2)', [senhaHash, email]);
    }

    await pgPool.query('DELETE FROM public.password_tokens WHERE token = $1', [token]);

    res.render('nova-senha', {
      token: null,
      success: 'Senha redefinida com sucesso. Você já pode fazer login.',
      error: null
    });
  } catch (err) {
    console.error('Erro em POST /nova-senha:', err.message);
    res.render('nova-senha', {
      token: null,
      error: 'Erro ao processar sua solicitação.',
      success: null
    });
  }
});

