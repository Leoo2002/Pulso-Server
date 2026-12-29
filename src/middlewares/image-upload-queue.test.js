const { test, mock } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { imageUploadQueue, withImageUpload } = require('./image-upload-queue');

function request() {
  const res = new EventEmitter();
  Object.assign(res, {
    locals: {}, statusCode: 200, destroyed: false, writableEnded: false,
    set(name, value) { this.headers = { ...this.headers, [name]: value }; return this; },
    status(code) { this.statusCode = code; return this; },
    json(value) { this.body = value; this.writableEnded = true; this.emit('finish'); return this; }
  });
  const req = { is: () => true, originalUrl: '/api/crearTicketera', user: {} };
  let admitted = false;
  imageUploadQueue(req, res, () => { admitted = true; });
  return { req, res, get admitted() { return admitted; } };
}

test('limits active uploads, bounds the queue and admits waiting requests in order', () => {
  const requests = Array.from({ length: 7 }, request);
  assert.deepEqual(requests.map(item => item.admitted), [true, true, false, false, false, false, false]);
  assert.equal(requests[6].res.statusCode, 503);
  assert.equal(requests[6].res.headers['Retry-After'], '15');
  requests[0].res.emit('finish');
  assert.equal(requests[2].admitted, true);
  requests[3].res.emit('close');
  requests[1].res.emit('finish');
  assert.equal(requests[4].admitted, true);
  assert.equal(requests[3].admitted, false);
  for (const index of [2, 4]) requests[index].res.emit('finish');
  assert.equal(requests[5].admitted, true);
  requests[5].res.emit('finish');
});

test('keeps a disconnected active request counted until its handler finishes', async () => {
  const first = request();
  const second = request();
  const third = request();
  let finish;
  const running = withImageUpload(() => new Promise(resolve => { finish = resolve; }))(
    first.req, first.res, error => { throw error; }
  );
  first.res.emit('close');
  assert.equal(third.admitted, false);
  finish();
  await running;
  assert.equal(third.admitted, true);
  second.res.emit('finish');
  third.res.emit('finish');
});

test('does not start an upload handler after the client disconnects before processing', async () => {
  const first = request();
  first.res.emit('close');
  let called = false;
  await withImageUpload(async () => { called = true; })(first.req, first.res, error => { throw error; });
  assert.equal(called, false);
});

test('times out queued requests and does not admit them later', () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const first = request();
    const second = request();
    const third = request();
    mock.timers.tick(15_000);
    assert.equal(third.res.statusCode, 503);
    assert.equal(third.admitted, false);
    first.res.emit('finish');
    second.res.emit('finish');
    assert.equal(third.admitted, false);
  } finally {
    mock.timers.reset();
  }
});
