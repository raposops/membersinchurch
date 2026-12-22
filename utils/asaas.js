const crypto = require('crypto');

const TRIAL_DIAS = 14;
const CARENCIA_INADIMPLENCIA_DIAS = 5;

const PLANOS_SAAS = {
  MONTHLY: {
    ciclo: 'MONTHLY',
    nome: 'Plano Completo — Mensal',
    tituloCurto: 'Mensal',
    valor: 59.90,
    valorMensalEquiv: 59.90,
    descricao: 'Members In Church — Plano Completo (Mensal)',
    badge: 'Sem fidelidade',
    economia: null
  },
  YEARLY: {
    ciclo: 'YEARLY',
    nome: 'Plano Completo — Anual',
    tituloCurto: 'Anual',
    valor: 599.00,
    valorMensalEquiv: 49.92,
    descricao: 'Members In Church — Plano Completo (Anual · 2 meses grátis)',
    badge: '2 meses grátis',
    economia: 119.80
  }
};

const BILLING_TYPES = [
  { key: 'UNDEFINED', label: 'Escolher na fatura (Pix, Boleto ou Cartão)', desc: 'A igreja escolhe como pagar direto no link seguro do Asaas' },
  { key: 'PIX', label: 'Pix', desc: 'Liberação imediata com QR Code e Pix Copia e Cola' },
  { key: 'BOLETO', label: 'Boleto Bancário', desc: 'Compensação bancária em até 1 dia útil' },
  { key: 'CREDIT_CARD', label: 'Cartão de Crédito', desc: 'Cobrança recorrente automática no cartão' }
];

const BILLING_TYPES_VALIDOS = new Set(BILLING_TYPES.map(b => b.key));

function getAsaasConfig() {
  const env = String(process.env.ASAAS_ENV || 'sandbox').toLowerCase() === 'production' ? 'production' : 'sandbox';
  const apiKey = (process.env.ASAAS_API_KEY || '').trim();
  const webhookToken = (process.env.ASAAS_WEBHOOK_TOKEN || '').trim();
  const baseUrl = env === 'production'
    ? 'https://api.asaas.com/v3'
    : 'https://api-sandbox.asaas.com/v3';

  return {
    env,
    apiKey,
    webhookToken,
    baseUrl,
    configurado: apiKey.length >= 10
  };
}

function limparDigitos(val) {
  return String(val || '').replace(/\D/g, '');
}

function validarCpfCnpjBasico(val) {
  const dig = limparDigitos(val);
  return dig.length === 11 || dig.length === 14;
}

async function asaasRequest(method, endpoint, body) {
  const cfg = getAsaasConfig();
  if (!cfg.configurado) {
    throw new Error('Integração Asaas ainda não configurada. Defina ASAAS_API_KEY no arquivo .env.');
  }

  const opts = {
    method,
    headers: {
      'access_token': cfg.apiKey,
      'Content-Type': 'application/json',
      'User-Agent': 'MembersInChurch/2.0'
    }
  };
  if (body !== undefined && method !== 'GET') {
    opts.body = JSON.stringify(body);
  }

  const res = await fetch(`${cfg.baseUrl}${endpoint}`, opts);
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : {};
  } catch (e) {
    json = { raw: text };
  }

  if (!res.ok) {
    const msgAsaas =
      (json && Array.isArray(json.errors) && json.errors[0] && json.errors[0].description) ||
      (json && json.message) ||
      `Erro HTTP ${res.status} na API do Asaas`;
    const err = new Error(msgAsaas);
    err.status = res.status;
    err.asaasResponse = json;
    throw err;
  }

  return json;
}

/**
 * Cria ou atualiza o cliente da igreja no Asaas.
 */
async function criarOuAtualizarCliente(admin, cpfCnpj) {
  const cpfCnpjLimpo = limparDigitos(cpfCnpj || admin.assinatura_cpf_cnpj || admin.igreja_cnpj);
  if (!validarCpfCnpjBasico(cpfCnpjLimpo)) {
    throw new Error('Informe um CPF (11 dígitos) ou CNPJ (14 dígitos) válido para emissão da cobrança no Asaas.');
  }

  const payload = {
    name: (admin.nome_igreja || admin.nome || 'Igreja Members In Church').trim(),
    email: (admin.igreja_email || admin.email || '').trim(),
    cpfCnpj: cpfCnpjLimpo,
    mobilePhone: limparDigitos(admin.igreja_telefone) || undefined,
    postalCode: limparDigitos(admin.igreja_cep) || undefined,
    address: admin.igreja_endereco || undefined,
    addressNumber: admin.igreja_numero || undefined,
    province: admin.igreja_bairro || undefined,
    externalReference: `admin_${admin.id}`,
    notificationDisabled: false
  };

  if (admin.asaas_customer_id) {
    try {
      const updated = await asaasRequest('PUT', `/customers/${admin.asaas_customer_id}`, payload);
      return updated.id || admin.asaas_customer_id;
    } catch (e) {
      // Se o customer foi deletado/trocou de sandbox para produção, cria um novo
      console.warn('Cliente Asaas anterior não encontrado, criando novo:', e.message);
    }
  }

  const created = await asaasRequest('POST', '/customers', payload);
  return created.id;
}

/**
 * Cria assinatura recorrente no Asaas (Mensal ou Anual).
 */
async function criarAssinatura({ customerId, ciclo, billingType, nextDueDate, adminId }) {
  const plano = PLANOS_SAAS[ciclo] || PLANOS_SAAS.MONTHLY;
  const bt = BILLING_TYPES_VALIDOS.has(billingType) ? billingType : 'UNDEFINED';
  const due = nextDueDate || new Date().toISOString().slice(0, 10);

  return asaasRequest('POST', '/subscriptions', {
    customer: customerId,
    billingType: bt,
    value: plano.valor,
    nextDueDate: due,
    cycle: plano.ciclo,
    description: plano.descricao,
    externalReference: `admin_${adminId}`
  });
}

async function listarCobrancasAssinatura(subscriptionId) {
  if (!subscriptionId) return [];
  const data = await asaasRequest('GET', `/subscriptions/${subscriptionId}/payments?limit=20`);
  return Array.isArray(data.data) ? data.data : [];
}

async function obterPixQrCode(paymentId) {
  if (!paymentId) return null;
  try {
    const data = await asaasRequest('GET', `/payments/${paymentId}/pixQrCode`);
    return {
      encodedImage: data.encodedImage || null,
      payload: data.payload || null,
      expirationDate: data.expirationDate || null
    };
  } catch (e) {
    return null;
  }
}

async function cancelarAssinatura(subscriptionId) {
  if (!subscriptionId) return null;
  return asaasRequest('DELETE', `/subscriptions/${subscriptionId}`);
}

/**
 * Valida token enviado pelo Asaas no header `asaas-access-token`.
 */
function validarTokenWebhook(headerToken) {
  const cfg = getAsaasConfig();
  if (!cfg.webhookToken) {
    // Em sandbox sem token definido, avisa no log mas rejeita em produção
    if (cfg.env === 'production') return false;
    return true;
  }
  const recebido = String(headerToken || '');
  const esperado = cfg.webhookToken;
  if (recebido.length !== esperado.length) return false;
  return crypto.timingSafeEqual(Buffer.from(recebido), Buffer.from(esperado));
}

/**
 * Avalia o estado efetivo da assinatura / trial de uma igreja.
 */
function avaliarStatusAssinatura(adminRow) {
  const agora = new Date();
  const statusDb = (adminRow && adminRow.assinatura_status) || 'trial';
  const ciclo = (adminRow && adminRow.assinatura_ciclo === 'YEARLY') ? 'YEARLY' : 'MONTHLY';
  const planoAtual = PLANOS_SAAS[ciclo] || PLANOS_SAAS.MONTHLY;

  const trialFim = adminRow && adminRow.trial_fim ? new Date(adminRow.trial_fim) : new Date(agora.getTime() + TRIAL_DIAS * 86400000);
  const ativaAte = adminRow && adminRow.assinatura_ativa_ate ? new Date(adminRow.assinatura_ativa_ate) : null;

  const diffTrialMs = trialFim.getTime() - agora.getTime();
  const diasRestantesTrial = Math.max(0, Math.ceil(diffTrialMs / 86400000));

  if (statusDb === 'lifetime') {
    return {
      statusDb,
      statusEfetivo: 'lifetime',
      bloqueado: false,
      emTrial: false,
      isLifetime: true,
      diasRestantesTrial: 0,
      trialFim,
      ciclo,
      planoAtual,
      mostrarBanner: false,
      motivoBloqueio: null
    };
  }

  if (statusDb === 'active') {
    return {
      statusDb,
      statusEfetivo: 'active',
      bloqueado: false,
      emTrial: false,
      diasRestantesTrial: 0,
      trialFim,
      ciclo,
      planoAtual,
      mostrarBanner: false,
      motivoBloqueio: null
    };
  }

  if (statusDb === 'trial') {
    if (diffTrialMs > 0) {
      return {
        statusDb,
        statusEfetivo: 'trial',
        bloqueado: false,
        emTrial: true,
        diasRestantesTrial,
        trialFim,
        ciclo,
        planoAtual,
        mostrarBanner: true,
        bannerUrgente: diasRestantesTrial <= 5,
        motivoBloqueio: null
      };
    }
    return {
      statusDb,
      statusEfetivo: 'expired',
      bloqueado: true,
      emTrial: false,
      diasRestantesTrial: 0,
      trialFim,
      ciclo,
      planoAtual,
      mostrarBanner: true,
      bannerUrgente: true,
      motivoBloqueio: 'Seu período de teste gratuito de 14 dias terminou. Ative o Plano Completo para continuar acessando todos os dados da sua igreja.'
    };
  }

  if (statusDb === 'overdue') {
    const proxCobranca = adminRow && adminRow.assinatura_proxima_cobranca
      ? new Date(adminRow.assinatura_proxima_cobranca)
      : null;
    const diasAtraso = proxCobranca
      ? Math.floor((agora.getTime() - proxCobranca.getTime()) / 86400000)
      : CARENCIA_INADIMPLENCIA_DIAS + 1;

    if (diasAtraso <= CARENCIA_INADIMPLENCIA_DIAS) {
      return {
        statusDb,
        statusEfetivo: 'overdue_grace',
        bloqueado: false,
        emTrial: false,
        diasRestantesTrial: 0,
        trialFim,
        ciclo,
        planoAtual,
        mostrarBanner: true,
        bannerUrgente: true,
        motivoBloqueio: null
      };
    }

    return {
      statusDb,
      statusEfetivo: 'overdue',
      bloqueado: true,
      emTrial: false,
      diasRestantesTrial: 0,
      trialFim,
      ciclo,
      planoAtual,
      mostrarBanner: true,
      bannerUrgente: true,
      motivoBloqueio: 'Existe uma fatura vencida na assinatura da igreja. Regularize o pagamento para liberar o acesso imediatamente.'
    };
  }

  // canceled ou expired — se ainda houver período pago vigente, mantém liberado até acabar
  if (ativaAte && ativaAte.getTime() > agora.getTime()) {
    return {
      statusDb,
      statusEfetivo: 'active',
      bloqueado: false,
      emTrial: false,
      diasRestantesTrial: 0,
      trialFim,
      ciclo,
      planoAtual,
      mostrarBanner: false,
      motivoBloqueio: null
    };
  }

  return {
    statusDb,
    statusEfetivo: statusDb === 'canceled' ? 'canceled' : 'expired',
    bloqueado: true,
    emTrial: false,
    diasRestantesTrial: 0,
    trialFim,
    ciclo,
    planoAtual,
    mostrarBanner: true,
    bannerUrgente: true,
    motivoBloqueio: 'A assinatura desta igreja está inativa. Ative o Plano Completo para restaurar o acesso com todos os seus dados preservados.'
  };
}

module.exports = {
  TRIAL_DIAS,
  CARENCIA_INADIMPLENCIA_DIAS,
  PLANOS_SAAS,
  BILLING_TYPES,
  BILLING_TYPES_VALIDOS,
  getAsaasConfig,
  limparDigitos,
  validarCpfCnpjBasico,
  criarOuAtualizarCliente,
  criarAssinatura,
  listarCobrancasAssinatura,
  obterPixQrCode,
  cancelarAssinatura,
  validarTokenWebhook,
  avaliarStatusAssinatura
};
