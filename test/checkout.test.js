import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { request as httpRequest } from 'node:http';
import { test } from 'node:test';
import { SMTPServer } from 'smtp-server';

test('checkout, confirmação, login, painel e rastreio', { timeout: 35_000 }, t => checkoutFlow(t, false));
test('checkout e painel em endereços separados', { timeout: 35_000 }, t => checkoutFlow(t, true));

async function checkoutFlow(t, separatePanel) {
  const messages = [];
  const smtp = new SMTPServer({
    authOptional: true,
    disabledCommands: ['AUTH', 'STARTTLS'],
    disableReverseLookup: true,
    closeTimeout: 200,
    onData(stream, session, callback) {
      const chunks = [];
      stream.on('data', chunk => chunks.push(chunk));
      stream.on('end', () => {
        messages.push({ to: session.envelope.rcptTo[0].address, body: Buffer.concat(chunks).toString().replace(/=\r?\n/g, '') });
        callback();
      });
      stream.on('error', callback);
    },
  });
  await new Promise((resolve, reject) => {
    smtp.once('error', reject);
    smtp.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => new Promise(resolve => smtp.close(resolve)));

  const password = randomBytes(24).toString('hex');
  const server = spawn(process.execPath, ['server.js'], {
    env: {
      ...process.env,
      HOST: '127.0.0.1', PORT: '0', SECURE_COOKIE: 'false',
      APP_PUBLIC_URL: separatePanel ? 'https://loja.example.test' : '',
      APP_ADMIN_URL: separatePanel ? 'https://painel.example.test' : '',
      DATABASE_URL: '', DB_PATH: ':memory:', ADMIN_USER: 'teste', ADMIN_PASSWORD: password,
      CUSTOMER_PIN_SECRET: randomBytes(32).toString('hex'), MAIL_FROM: 'loja@example.test',
      SMTP_URL: `smtp://127.0.0.1:${smtp.server.address().port}`,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(async () => {
    if (server.exitCode !== null || server.signalCode !== null) return;
    const exited = once(server, 'exit');
    server.kill();
    await exited;
  });
  server.stderr.on('data', data => t.diagnostic(data.toString().trim()));
  const origin = await new Promise((resolve, reject) => {
    server.stdout.on('data', data => {
      const url = data.toString().match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
      if (url) resolve(url);
    });
    server.once('error', reject);
    server.once('exit', code => reject(new Error(`Servidor de teste encerrou com código ${code}`)));
  });

  function request(path, { data, cookie, panel = false } = {}) {
    const headers = { connection: 'close' };
    if (separatePanel) headers.host = panel ? 'painel.example.test' : 'loja.example.test';
    if (cookie) headers.cookie = cookie;
    if (data !== undefined) headers['content-type'] = 'application/json';
    const method = data === undefined ? 'GET' : 'POST';
    return new Promise((resolve, reject) => {
      const outgoing = httpRequest(origin + path, { method, headers }, async incoming => {
        try {
          const chunks = [];
          for await (const chunk of incoming) chunks.push(chunk);
          resolve(new Response(Buffer.concat(chunks), { status: incoming.statusCode, headers: incoming.headers }));
        } catch (error) {
          reject(error);
        }
      });
      outgoing.on('error', reject);
      outgoing.end(JSON.stringify(data));
    });
  }

  const panelRequest = (path, options) => request(path, { ...options, panel: true });
  assert.equal((await request('/healthz')).status, 200);
  if (separatePanel) {
    assert.equal((await panelRequest('/healthz')).status, 200);
    assert.equal((await panelRequest('/')).headers.get('location'), '/painel');
    assert.equal((await panelRequest('/painel')).status, 200);
    assert.equal((await panelRequest('/painel.js')).status, 200);
    assert.equal((await panelRequest('/api/pedidos', { data: {} })).status, 404);
    assert.equal((await request('/painel')).status, 404);
    assert.equal((await request('/painel.js')).status, 404);
    assert.equal((await request('/api/login', { data: { user: 'teste', password } })).status, 404);
  }

  const login = await panelRequest('/api/login', { data: { user: 'teste', password } });
  assert.equal(login.status, 200);
  const owner = login.headers.get('set-cookie').split(';')[0];
  assert.equal((await request('/')).status, 200);
  assert.equal((await request('/fotos/produto-059.jpg')).status, 200);
  assert.equal((await panelRequest('/api/painel/pedidos')).status, 401);
  if (separatePanel) assert.equal((await request('/api/painel/pedidos', { cookie: owner })).status, 404);

  const email = 'cliente@example.test';
  const checkout = await request('/api/pedidos', { data: {
    customer: 'Cliente de teste', cpf: '529.982.247-25', email, pin: '0463', whatsapp: '(48) 99999-9999',
    address: { cep: '88000-000', street: 'Rua de Teste', number: '123', district: 'Centro', city: 'Florianópolis', uf: 'SC' },
    requestId: randomBytes(16).toString('hex'), items: [{ id: 1, quantity: 2 }, { id: 8, quantity: 1 }], total: 1,
  } });
  assert.equal(checkout.status, 202);
  assert.deepEqual(await (await panelRequest('/api/painel/pedidos', { cookie: owner })).json(), []);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].to, email);
  const token = messages[0].body.match(/\/confirmar-email#([a-f0-9]{64})/)?.[1];
  assert.ok(token);
  assert.equal((await request('/confirmar-email')).status, 200);

  const confirmed = await request('/api/cliente/confirmar', { data: { token } });
  assert.equal(confirmed.status, 200);
  const { order } = await confirmed.json();
  assert.equal(order.total, 57000);
  assert.equal((await request('/api/cliente/confirmar', { data: { token } })).status, 400);
  assert.equal((await request(`/api/cliente/pedidos/${order.id}`)).status, 401);

  const clientLogin = await request('/api/cliente/entrar', { data: { email, pin: '0463' } });
  assert.equal(clientLogin.status, 200);
  const customer = clientLogin.headers.get('set-cookie').split(';')[0];
  const orders = await (await request('/api/cliente/pedidos', { cookie: customer })).json();
  assert.deepEqual(orders.map(({ id, total }) => ({ id, total })), [{ id: order.id, total: 57000 }]);
  assert.equal((await (await panelRequest('/api/painel/novos', { cookie: owner })).json()).count, 1);
  const detail = await panelRequest(`/api/painel/pedidos/${order.id}/abrir`, { data: {}, cookie: owner });
  assert.equal(detail.status, 200);
  const opened = await detail.json();
  assert.equal(opened.address.street, 'Rua de Teste');
  assert.equal(opened.cpf, undefined);
  assert.equal((await (await panelRequest('/api/painel/novos', { cookie: owner })).json()).count, 0);
  assert.equal((await panelRequest(`/painel/imprimir/${order.id}`, { cookie: owner })).status, 200);

  const shipment = await panelRequest(`/api/painel/pedidos/${order.id}/status`, {
    cookie: owner, data: { status: 'enviado', carrier: 'Transportadora de teste', tracking: 'TESTE123' },
  });
  assert.equal(shipment.status, 200);
  assert.equal((await shipment.json()).mail_status, 'sent');
  assert.equal(messages.length, 2);
  assert.equal(messages[1].to, email);
  assert.match(messages[1].body, /TESTE123/);

  const whatsappOrder = {
    customer: 'Cliente WhatsApp', whatsapp: '(48) 99999-9999',
    address: { cep: '88000-000', street: 'Rua de Teste', number: '123', district: 'Centro', city: 'Florianópolis', uf: 'SC' },
    requestId: randomBytes(16).toString('hex'), items: [{ id: 1, quantity: 2 }, { id: 8, quantity: 1 }], total: 1,
  };
  const invalidWhatsapp = await request('/api/pedidos/whatsapp', { data: { ...whatsappOrder, items: [] } });
  assert.equal(invalidWhatsapp.status, 400);
  const registration = await request('/api/pedidos/whatsapp', { data: whatsappOrder, cookie: customer });
  assert.equal(registration.status, 201);
  const registered = await registration.json();
  assert.equal(registered.total, 57000);
  assert.deepEqual(await (await request('/api/pedidos/whatsapp', { data: whatsappOrder })).json(), registered);
  const whatsappOrders = await (await panelRequest('/api/painel/pedidos', { cookie: owner })).json();
  assert.equal(whatsappOrders.filter(row => row.id === registered.id).length, 1);
  const whatsappDetail = await (await panelRequest(`/api/painel/pedidos/${registered.id}`, { cookie: owner })).json();
  assert.equal(whatsappDetail.email, null);
  assert.equal(whatsappDetail.address.street, 'Rua de Teste');
  assert.equal((await request(`/api/cliente/pedidos/${registered.id}`, { cookie: customer })).status, 404);
  const whatsappShipment = await panelRequest(`/api/painel/pedidos/${registered.id}/status`, {
    cookie: owner, data: { status: 'enviado', carrier: 'Transportadora de teste', tracking: 'WHATSAPP123' },
  });
  assert.equal(whatsappShipment.status, 200);
  assert.equal((await whatsappShipment.json()).mail_status, null);
  assert.equal(messages.length, 2);

  for (let attempt = 0; attempt < 3; attempt++) {
    const denied = await panelRequest('/api/login', { data: { user: 'teste', password: 'senha-incorreta' } });
    assert.equal(denied.status, 401);
  }
  const blocked = await panelRequest('/api/login', { data: { user: 'teste', password } });
  assert.equal(blocked.status, 429);
  assert.equal(blocked.headers.has('set-cookie'), false);
}
