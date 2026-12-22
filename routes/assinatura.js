const express = require('express');
const bcrypt = require('bcryptjs');
const asaas = require('../utils/asaas');
const { createRateLimiter } = require('../utils/security');

const router = express.Router();
const signupRateLimiter = createRateLimiter({
  windowMs: 60 * 60 * 1000,
  max: 10,
  message: 'Muitas tentativas de criação de conta. Tente novamente mais tarde.'
});

async function upsertFaturaLocal(pgPool, adminId, payment, ciclo, pixData) {
  if (!payment || !payment.id) return;
  const status = String(payment.status || 'PENDING').toUpperCase();
  const pago = ['RECEIVED', 'CONFIRMED', 'RECEIVED_IN_CASH'].includes(status);
  const pagoEm = pago ? (payment.confirmedDate || payment.paymentDate || new Date().toISOString()) : null;

  await pgPool.query(
    `INSERT INTO public.assinatura_faturas (
      admin_id, asaas_payment_id, asaas_subscription_id, ciclo, valor, billing_type,
      status, vencimento, pago_em, invoice_url, bank_slip_url, pix_qr_code, pix_payload, descricao, atualizado_em
    ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,NOW())
    ON CONFLICT (asaas_payment_id) DO UPDATE SET
      status = EXCLUDED.status,
      billing_type = COALESCE(EXCLUDED.billing_type, public.assinatura_faturas.billing_type),
      vencimento = COALESCE(EXCLUDED.vencimento, public.assinatura_faturas.vencimento),
      pago_em = COALESCE(EXCLUDED.pago_em, public.assinatura_faturas.pago_em),
      invoice_url = COALESCE(EXCLUDED.invoice_url, public.assinatura_faturas.invoice_url),
      bank_slip_url = COALESCE(EXCLUDED.bank_slip_url, public.assinatura_faturas.bank_slip_url),
      pix_qr_code = COALESCE(EXCLUDED.pix_qr_code, public.assinatura_faturas.pix_qr_code),
      pix_payload = COALESCE(EXCLUDED.pix_payload, public.assinatura_faturas.pix_payload),
      atualizado_em = NOW()`,
    [
      adminId,
      payment.id,
      payment.subscription || null,
      ciclo || 'MONTHLY',
      Number(payment.value || 0),
      payment.billingType || 'UNDEFINED',
      status,
      payment.dueDate || null,
      pagoEm,
      payment.invoiceUrl || null,
      payment.bankSlipUrl || null,
      pixData && pixData.encodedImage ? pixData.encodedImage : null,
      pixData && pixData.payload ? pixData.payload : null,
      payment.description || null
    ]
  );
}

function calcularAtivaAte(ciclo) {
  const dias = ciclo === 'YEARLY' ? 370 : 35;
  return new Date(Date.now() + dias * 86400000).toISOString();
}

async function resolverAdminDoWebhook(pgPool, payment, subscription) {
  const extRef = (payment && payment.externalReference) || (subscription && subscription.externalReference) || '';
  const match = /^admin_(\d+)$/.exec(String(extRef));
  if (match) {
    const r = await pgPool.query('SELECT * FROM public.admins WHERE id = $1', [Number(match[1])]);
    if (r.rows.length > 0) return r.rows[0];
  }

  const subId = (payment && payment.subscription) || (subscription && subscription.id) || null;
  if (subId) {
    const r = await pgPool.query('SELECT * FROM public.admins WHERE asaas_subscription_id = $1 LIMIT 1', [subId]);
    if (r.rows.length > 0) return r.rows[0];
  }

  const custId = (payment && payment.customer) || (subscription && subscription.customer) || null;
  if (custId) {
    const r = await pgPool.query('SELECT * FROM public.admins WHERE asaas_customer_id = $1 LIMIT 1', [custId]);
    if (r.rows.length > 0) return r.rows[0];
  }

  return null;
}

module.exports = function createAssinaturaRouter(pgPool) {
  // =========================================================================
  // 1. SELF-SERVE: CRIAR CONTA DA IGREJA COM TRIAL GRATUITO DE 14 DIAS
  // =========================================================================
  router.get('/cadastro-igreja', (req, res) => {
    res.render('cadastro_igreja', {
      error: null,
      valores: {},
      planos: asaas.PLANOS_SAAS,
      trialDias: asaas.TRIAL_DIAS
    });
  });

  router.post('/cadastro-igreja', signupRateLimiter, async (req, res) => {
    const {
      nome_igreja,
      nome,
      email,
      igreja_telefone,
      igreja_cnpj,
      senha,
      confirmar_senha
    } = req.body;

    const valores = { nome_igreja, nome, email, igreja_telefone, igreja_cnpj };
    const emailLimpo = (email || '').trim().toLowerCase();
    const nomeLimpo = (nome || '').trim();
    const igrejaLimpa = (nome_igreja || '').trim();

    if (!igrejaLimpa || !nomeLimpo || !emailLimpo || !senha) {
      return res.render('cadastro_igreja', {
        error: 'Preencha nome da igreja, seu nome, e-mail e senha.',
        valores,
        planos: asaas.PLANOS_SAAS,
        trialDias: asaas.TRIAL_DIAS
      });
    }

    if (String(senha).length < 6) {
      return res.render('cadastro_igreja', {
        error: 'A senha precisa ter pelo menos 6 caracteres.',
        valores,
        planos: asaas.PLANOS_SAAS,
        trialDias: asaas.TRIAL_DIAS
      });
    }

    if (senha !== confirmar_senha) {
      return res.render('cadastro_igreja', {
        error: 'As senhas não coincidem.',
        valores,
        planos: asaas.PLANOS_SAAS,
        trialDias: asaas.TRIAL_DIAS
      });
    }

    try {
      const dup = await pgPool.query('SELECT id FROM public.admins WHERE LOWER(email) = $1 LIMIT 1', [emailLimpo]);
      if (dup.rows.length > 0) {
        return res.render('cadastro_igreja', {
          error: 'Já existe uma conta administrativa cadastrada com este e-mail.',
          valores,
          planos: asaas.PLANOS_SAAS,
          trialDias: asaas.TRIAL_DIAS
        });
      }

      const senhaHash = await bcrypt.hash(senha, 10);
      const trialInicio = new Date();
      const trialFim = new Date(trialInicio.getTime() + asaas.TRIAL_DIAS * 86400000);

      const ins = await pgPool.query(
        `INSERT INTO public.admins (
          nome, email, senha, nome_igreja, igreja_tipo, igreja_telefone, igreja_email, igreja_cnpj,
          assinatura_status, assinatura_ciclo, trial_inicio, trial_fim, assinatura_cpf_cnpj
        ) VALUES ($1,$2,$3,$4,'sede',$5,$2,$6,'trial','MONTHLY',$7,$8,$6)
        RETURNING id, nome, nome_igreja, igreja_tipo, igreja_logo`,
        [
          nomeLimpo,
          emailLimpo,
          senhaHash,
          igrejaLimpa,
          (igreja_telefone || '').trim() || null,
          (igreja_cnpj || '').trim() || null,
          trialInicio.toISOString(),
          trialFim.toISOString()
        ]
      );

      const novoAdmin = ins.rows[0];

      // Cria ministérios iniciais padrão para a nova igreja começar pronta
      const ministeriosIniciais = ['Louvor', 'Diaconato', 'Secretaria', 'Tesouraria', 'Jovens', 'Infantil', 'Intercessão'];
      for (const mNome of ministeriosIniciais) {
        await pgPool.query(
          'INSERT INTO public.ministerios (nome, admin_id) VALUES ($1, $2)',
          [mNome, novoAdmin.id]
        );
      }

      // Faz login automático já no trial de 14 dias
      req.session.adminId = novoAdmin.id;
      req.session.adminNome = novoAdmin.nome;
      req.session.nomeIgreja = novoAdmin.nome_igreja;
      req.session.igrejaTipo = novoAdmin.igreja_tipo || 'sede';
      req.session.igrejaLogo = novoAdmin.igreja_logo || null;
      req.session.igrejaLoaded = true;

      return res.redirect('/dashboard');
    } catch (err) {
      console.error('Erro ao cadastrar nova igreja:', err);
      return res.render('cadastro_igreja', {
        error: 'Não foi possível criar a conta agora. Tente novamente.',
        valores,
        planos: asaas.PLANOS_SAAS,
        trialDias: asaas.TRIAL_DIAS
      });
    }
  });

  // =========================================================================
  // 2. PAINEL DE ASSINATURA (EXCLUSIVO DO ADMINISTRADOR)
  // =========================================================================
  router.get('/assinatura', async (req, res) => {
    if (!req.session || (!req.session.adminId && !req.session.usuarioId)) {
      return res.redirect('/');
    }

    // Usuários comuns (não-admin) com assinatura expirada veem aviso amigável
    if (!req.session.adminId) {
      return res.render('assinatura_bloqueada', {
        nomeIgreja: req.session.nomeIgreja || 'Sua Igreja'
      });
    }

    try {
      const [adminRes, faturasRes] = await Promise.all([
        pgPool.query('SELECT * FROM public.admins WHERE id = $1', [req.session.adminId]),
        pgPool.query(
          `SELECT * FROM public.assinatura_faturas
           WHERE admin_id = $1
           ORDER BY COALESCE(vencimento, criado_em::date) DESC, id DESC
           LIMIT 24`,
          [req.session.adminId]
        )
      ]);

      if (adminRes.rows.length === 0) return res.redirect('/');
      const admin = adminRes.rows[0];
      const statusInfo = asaas.avaliarStatusAssinatura(admin);
      const asaasCfg = asaas.getAsaasConfig();

      const faturaAberta = faturasRes.rows.find(f => ['PENDING', 'OVERDUE'].includes(String(f.status || '').toUpperCase())) || null;
      const hostBase = `${req.protocol}://${req.get('host')}`;

      res.render('assinatura', {
        admin,
        statusInfo,
        faturas: faturasRes.rows,
        faturaAberta,
        planos: asaas.PLANOS_SAAS,
        billingTypes: asaas.BILLING_TYPES,
        asaasConfigurado: asaasCfg.configurado,
        asaasEnv: asaasCfg.env,
        webhookUrl: `${hostBase}/webhooks/asaas`,
        msg: req.query.msg || null,
        err: req.query.err || null
      });
    } catch (err) {
      console.error('Erro ao carregar página de assinatura:', err);
      res.status(500).send('Erro ao carregar página de assinatura.');
    }
  });

  // Criar ou trocar assinatura no Asaas
  router.post('/assinatura/assinar', async (req, res) => {
    if (!req.session || !req.session.adminId) return res.redirect('/');
    const adminId = req.session.adminId;
    const ciclo = req.body.ciclo === 'YEARLY' ? 'YEARLY' : 'MONTHLY';
    const billingType = asaas.BILLING_TYPES_VALIDOS.has(req.body.billing_type)
      ? req.body.billing_type
      : 'UNDEFINED';
    const cpfCnpj = (req.body.cpf_cnpj || '').trim();

    if (!asaas.getAsaasConfig().configurado) {
      return res.redirect('/assinatura?err=' + encodeURIComponent('Configure ASAAS_API_KEY no arquivo .env para gerar cobranças reais no Asaas.'));
    }

    if (!asaas.validarCpfCnpjBasico(cpfCnpj)) {
      return res.redirect('/assinatura?err=' + encodeURIComponent('Informe um CPF (11 dígitos) ou CNPJ (14 dígitos) válido para emitir a fatura.'));
    }

    try {
      const adminRes = await pgPool.query('SELECT * FROM public.admins WHERE id = $1', [adminId]);
      if (adminRes.rows.length === 0) return res.redirect('/');
      const admin = adminRes.rows[0];

      // 1. Cria ou atualiza cliente no Asaas
      const customerId = await asaas.criarOuAtualizarCliente(admin, cpfCnpj);

      // 2. Se já havia uma assinatura anterior ativa/pendente no Asaas, cancela antes de criar a nova
      if (admin.asaas_subscription_id) {
        try {
          await asaas.cancelarAssinatura(admin.asaas_subscription_id);
        } catch (e) {
          console.warn('Aviso ao cancelar assinatura anterior no Asaas:', e.message);
        }
      }

      // 3. Cria nova assinatura recorrente no Asaas (vencimento em até 3 dias para facilitar Pix/Boleto, ou hoje)
      const vencimentoInicial = new Date(Date.now() + 2 * 86400000).toISOString().slice(0, 10);
      const sub = await asaas.criarAssinatura({
        customerId,
        ciclo,
        billingType,
        nextDueDate: vencimentoInicial,
        adminId
      });

      // 4. Salva vínculo no banco (mantém trial se ainda estiver vigente, ou aguarda pagamento)
      const statusAtual = asaas.avaliarStatusAssinatura(admin);
      const novoStatusDb = statusAtual.emTrial ? 'trial' : admin.assinatura_status;

      await pgPool.query(
        `UPDATE public.admins
         SET asaas_customer_id = $1,
             asaas_subscription_id = $2,
             assinatura_ciclo = $3,
             assinatura_proxima_cobranca = $4,
             assinatura_cpf_cnpj = $5,
             assinatura_status = $6,
             assinatura_atualizada_em = NOW()
         WHERE id = $7`,
        [customerId, sub.id, ciclo, sub.nextDueDate || vencimentoInicial, cpfCnpj, novoStatusDb, adminId]
      );

      // 5. Busca primeira cobrança gerada + QR Code Pix (quando disponível)
      try {
        const payments = await asaas.listarCobrancasAssinatura(sub.id);
        for (const p of payments) {
          let pixData = null;
          if (['PENDING', 'OVERDUE'].includes(String(p.status || '').toUpperCase())) {
            pixData = await asaas.obterPixQrCode(p.id);
          }
          await upsertFaturaLocal(pgPool, adminId, p, ciclo, pixData);
        }
      } catch (eSync) {
        console.warn('Fatura criada no Asaas, mas sincronização inicial pendente:', eSync.message);
      }

      return res.redirect('/assinatura?msg=' + encodeURIComponent('Assinatura gerada no Asaas! Use o botão de pagamento ou QR Code Pix abaixo para ativar imediatamente.'));
    } catch (err) {
      console.error('Erro ao criar assinatura no Asaas:', err);
      return res.redirect('/assinatura?err=' + encodeURIComponent(err.message || 'Erro ao comunicar com o Asaas.'));
    }
  });

  // Sincronizar faturas manualmente com o Asaas (útil para testes locais / conferência imediata)
  router.post('/assinatura/sincronizar', async (req, res) => {
    if (!req.session || !req.session.adminId) return res.redirect('/');
    const adminId = req.session.adminId;

    if (!asaas.getAsaasConfig().configurado) {
      return res.redirect('/assinatura?err=' + encodeURIComponent('ASAAS_API_KEY não configurada no .env.'));
    }

    try {
      const adminRes = await pgPool.query('SELECT * FROM public.admins WHERE id = $1', [adminId]);
      const admin = adminRes.rows[0];
      if (!admin || !admin.asaas_subscription_id) {
        return res.redirect('/assinatura?err=' + encodeURIComponent('Nenhuma assinatura vinculada ao Asaas ainda.'));
      }

      const payments = await asaas.listarCobrancasAssinatura(admin.asaas_subscription_id);
      let temPago = false;
      let temVencido = false;

      for (const p of payments) {
        const st = String(p.status || '').toUpperCase();
        if (['RECEIVED', 'CONFIRMED', 'RECEIVED_IN_CASH'].includes(st)) temPago = true;
        if (st === 'OVERDUE') temVencido = true;

        let pixData = null;
        if (['PENDING', 'OVERDUE'].includes(st)) {
          pixData = await asaas.obterPixQrCode(p.id);
        }
        await upsertFaturaLocal(pgPool, adminId, p, admin.assinatura_ciclo, pixData);
      }

      if (temPago && !temVencido) {
        await pgPool.query(
          `UPDATE public.admins
           SET assinatura_status = 'active',
               assinatura_ativa_ate = $1,
               assinatura_atualizada_em = NOW()
           WHERE id = $2`,
          [calcularAtivaAte(admin.assinatura_ciclo), adminId]
        );
      } else if (temVencido) {
        await pgPool.query(
          `UPDATE public.admins
           SET assinatura_status = 'overdue',
               assinatura_atualizada_em = NOW()
           WHERE id = $1`,
          [adminId]
        );
      }

      return res.redirect('/assinatura?msg=' + encodeURIComponent('Faturas sincronizadas com o Asaas!'));
    } catch (err) {
      console.error('Erro ao sincronizar faturas:', err);
      return res.redirect('/assinatura?err=' + encodeURIComponent(err.message || 'Erro ao sincronizar com o Asaas.'));
    }
  });

  // Cancelar assinatura recorrente no Asaas
  router.post('/assinatura/cancelar', async (req, res) => {
    if (!req.session || !req.session.adminId) return res.redirect('/');
    const adminId = req.session.adminId;

    try {
      const adminRes = await pgPool.query('SELECT * FROM public.admins WHERE id = $1', [adminId]);
      const admin = adminRes.rows[0];
      if (admin && admin.asaas_subscription_id && asaas.getAsaasConfig().configurado) {
        try {
          await asaas.cancelarAssinatura(admin.asaas_subscription_id);
        } catch (e) {
          console.warn('Aviso ao cancelar no Asaas:', e.message);
        }
      }

      await pgPool.query(
        `UPDATE public.admins
         SET assinatura_status = 'canceled',
             asaas_subscription_id = NULL,
             assinatura_atualizada_em = NOW()
         WHERE id = $1`,
        [adminId]
      );

      return res.redirect('/assinatura?msg=' + encodeURIComponent('Assinatura cancelada. Seus dados continuam salvos e você pode reativar quando quiser.'));
    } catch (err) {
      console.error('Erro ao cancelar assinatura:', err);
      return res.redirect('/assinatura?err=' + encodeURIComponent('Erro ao cancelar assinatura.'));
    }
  });

  // =========================================================================
  // 3. WEBHOOK OFICIAL DO ASAAS (POST /webhooks/asaas)
  // =========================================================================
  router.post('/webhooks/asaas', async (req, res) => {
    const tokenRecebido = req.headers['asaas-access-token'];
    if (!asaas.validarTokenWebhook(tokenRecebido)) {
      console.warn('Webhook Asaas rejeitado: token inválido.');
      return res.status(401).json({ ok: false, error: 'Unauthorized' });
    }

    const body = req.body || {};
    const eventType = String(body.event || 'UNKNOWN').toUpperCase();
    const payment = body.payment || null;
    const subscription = body.subscription || null;

    try {
      const admin = await resolverAdminDoWebhook(pgPool, payment, subscription);
      const adminId = admin ? admin.id : null;

      await pgPool.query(
        `INSERT INTO public.asaas_webhook_logs (event_type, asaas_payment_id, asaas_subscription_id, admin_id, payload)
         VALUES ($1, $2, $3, $4, $5)`,
        [
          eventType,
          payment ? payment.id : null,
          (payment && payment.subscription) || (subscription && subscription.id) || null,
          adminId,
          JSON.stringify(body)
        ]
      );

      if (admin && payment) {
        await upsertFaturaLocal(pgPool, admin.id, payment, admin.assinatura_ciclo, null);

        if (['PAYMENT_CONFIRMED', 'PAYMENT_RECEIVED', 'PAYMENT_RECEIVED_IN_CASH'].includes(eventType)) {
          await pgPool.query(
            `UPDATE public.admins
             SET assinatura_status = 'active',
                 assinatura_ativa_ate = $1,
                 assinatura_atualizada_em = NOW()
             WHERE id = $2`,
            [calcularAtivaAte(admin.assinatura_ciclo), admin.id]
          );
        } else if (eventType === 'PAYMENT_OVERDUE') {
          await pgPool.query(
            `UPDATE public.admins
             SET assinatura_status = 'overdue',
                 assinatura_proxima_cobranca = COALESCE($1::date, assinatura_proxima_cobranca),
                 assinatura_atualizada_em = NOW()
             WHERE id = $2`,
            [payment.dueDate || null, admin.id]
          );
        }
      }

      if (admin && ['SUBSCRIPTION_DELETED', 'SUBSCRIPTION_INACTIVATED'].includes(eventType)) {
        await pgPool.query(
          `UPDATE public.admins
           SET assinatura_status = 'canceled',
               assinatura_atualizada_em = NOW()
           WHERE id = $1`,
          [admin.id]
        );
      }

      return res.status(200).json({ received: true });
    } catch (err) {
      console.error('Erro ao processar webhook Asaas:', err);
      return res.status(500).json({ received: false });
    }
  });

  return router;
};
