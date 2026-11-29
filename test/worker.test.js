import assert from 'node:assert/strict';
import { test } from 'node:test';
import worker from '../worker.js';

test('a vitrine continua disponível sem um servidor configurado', async () => {
  const env = { ASSETS: { fetch: () => new Response('Vitrine') } };
  assert.equal(await (await worker.fetch(new Request('https://loja.example.test/'), env)).text(), 'Vitrine');
  const response = await worker.fetch(new Request('https://loja.example.test/api/painel/pedidos'), env);
  assert.equal(response.status, 503);
  assert.equal(response.headers.get('cache-control'), 'no-store');
});

test('login, cookies e impressão passam pelo servidor HTTPS', async t => {
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (request, options) => {
    requests.push(request);
    assert.equal(options.redirect, 'manual');
    assert.equal(options.cache, 'no-store');
    assert.equal(options.headers.has('host'), false);
    if (request.method === 'POST') {
      assert.deepEqual(await request.json(), { user: 'teste' });
      return Response.json({ ok: true }, { headers: { 'Set-Cookie': 'leva_session=teste; Secure; HttpOnly' } });
    }
    assert.equal(options.headers.get('cookie'), 'leva_session=teste');
    return new Response(null, { status: 303, headers: { Location: '/painel' } });
  });

  const env = { BACKEND_ORIGIN: 'https://node.example.test' };
  const login = await worker.fetch(new Request('https://loja.example.test/api/login', {
    method: 'POST', body: JSON.stringify({ user: 'teste' }), headers: { 'Content-Type': 'application/json' },
  }), env);
  assert.equal(login.status, 200);
  assert.match(login.headers.get('set-cookie'), /leva_session=teste/);
  const print = await worker.fetch(new Request('https://loja.example.test/painel/imprimir/12?modo=pdf', {
    headers: { cookie: 'leva_session=teste', host: 'loja.example.test' },
  }), env);
  assert.equal(print.status, 303);
  assert.equal(print.headers.get('location'), '/painel');
  assert.deepEqual(requests.map(request => request.url), [
    'https://node.example.test/api/login', 'https://node.example.test/painel/imprimir/12?modo=pdf',
  ]);
});
