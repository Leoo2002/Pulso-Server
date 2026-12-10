const { test } = require('node:test');
const assert = require('node:assert/strict');
const { ProductividadCache } = require('./productividad-cache');

test('productivity cache expires 30 seconds after a successful response', t => {
  let ahora = 1000;
  t.mock.method(Date, 'now', () => ahora);
  const cache = new ProductividadCache();
  const entrada = cache.iniciar('a');
  ahora += 5000;
  cache.guardar('a', entrada, '{"valor":1}');
  ahora += 29999;
  assert.equal(cache.consultar('a'), '{"valor":1}');
  ahora++;
  assert.equal(cache.consultar('a'), null);
  assert.equal(cache.bytes, 0);
});

test('productivity cache cannot overwrite a refresh with an older result or remove it on cancellation', () => {
  const cache = new ProductividadCache();
  const vieja = cache.iniciar('a');
  const nueva = cache.iniciar('a');
  cache.guardar('a', nueva, '{"valor":2}');
  cache.guardar('a', vieja, '{"valor":1}');
  cache.descartar('a', vieja);
  assert.equal(cache.consultar('a'), '{"valor":2}');
  const pendiente = cache.iniciar('a');
  cache.descartar('a', pendiente);
  assert.equal(cache.consultar('a'), null);
  assert.equal(cache.bytes, 0);
});

test('productivity cache bounds entries and serialized response bytes without caching oversized responses', () => {
  const cache = new ProductividadCache();
  for (let i = 0; i < 9; i++) {
    const clave = String(i);
    cache.guardar(clave, cache.iniciar(clave), '{}');
  }
  assert.equal(cache.entradas.size, 8);
  assert.equal(cache.consultar('0'), null);
  const grande = 'x'.repeat(5 * 1024 * 1024);
  cache.guardar('grande1', cache.iniciar('grande1'), grande);
  cache.guardar('grande2', cache.iniciar('grande2'), grande);
  assert.equal(cache.consultar('grande1'), null);
  assert.equal(cache.consultar('grande2'), grande);
  assert.ok(cache.bytes <= 8 * 1024 * 1024);
  cache.guardar('excesiva', cache.iniciar('excesiva'), 'x'.repeat(8 * 1024 * 1024 + 1));
  assert.equal(cache.consultar('excesiva'), null);
  assert.ok(cache.bytes <= 8 * 1024 * 1024);
});
