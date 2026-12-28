const test = require('node:test');
const { createServer } = require('node:http');
const { once } = require('node:events');
const assert = require('node:assert/strict');
const { prependHttp, renderResult } = require('../lib.js');
const frontend = require('../api/frontend.js');
const html = require('../api/html.js');
const json = require('../api/json.js');

test('bare hosts and localhost ports get a protocol after trimming', () => {
  assert.equal(prependHttp('  example.org/news  '), 'http://example.org/news');
  assert.equal(prependHttp('localhost:8080/post'), 'http://localhost:8080/post');
});

test('explicit schemes, protocol-relative URLs and paths are preserved', () => {
  for (const url of ['https://example.org', '//example.org', '/post', '../post']) {
    assert.equal(prependHttp(url), url);
  }
});

test('page title and description take precedence over Open Graph text', () => {
  const result = renderResult('https://example.org', {
    title: '  Page title  ',
    description: 'Page description',
    open_graph: {
      title: 'Other title',
      description: 'Other description',
      url: 'https://example.org/canonical',
    },
  });
  assert.ok(result.includes('<a href="https://example.org/canonical">Page title</a>'));
  assert.ok(result.includes('Page description'));
  assert.doesNotMatch(result, /Other title|Other description/);
});

test('a blank page title falls back to Open Graph and the requested URL', () => {
  const result = renderResult('https://example.org/post', {
    title: '  ',
    favicon: '/icon.png',
    open_graph: {
      title: 'Post',
      description: 'Summary',
      site_name: 'Example News',
      images: [{ url: '/first.png' }, { url: '/second.png' }],
    },
  });
  assert.ok(result.includes('<a href="https://example.org/post">Post</a>'));
  assert.ok(result.includes('Summary'));
  assert.ok(result.includes('Example News'));
  assert.ok(result.includes('src="/icon.png"'));
  assert.ok(result.includes('src="/first.png"'));
  assert.doesNotMatch(result, /second\.png/);
});

test('an empty title without other metadata leaves the preview empty', () => {
  for (const data of [{ title: '' }, { title: '', open_graph: { images: [] } }]) {
    assert.match(renderResult('https://example.org', data), /<blockquote>\s*<\/blockquote>/);
  }
});

function request(handler, method, url = '/') {
  return new Promise((resolve) => {
    handler({ method, url }, {
      writeHead(status, headers) {
        this.status = status;
        this.headers = headers;
      },
      end(body) {
        resolve({ status: this.status, headers: this.headers, body });
      },
    });
  });
}

test('the initial page shows a form without result links', () => {
  return request(frontend, 'GET').then(({ status, headers, body }) => {
    assert.equal(status, 200);
    assert.equal(headers['Content-Type'], 'text/html');
    assert.match(body, /<form method="get">/);
    assert.doesNotMatch(body, /\/api\/(html|json)\?/);
  });
});

test('the HTML endpoint returns an empty fragment without a URL', () => {
  return request(html, 'GET').then(({ status, headers, body }) => {
    assert.equal(status, 200);
    assert.equal(headers['Access-Control-Allow-Origin'], '*');
    assert.equal(body, '');
  });
});

test('unsupported methods return 405 in the requested format', () => {
  return Promise.all([frontend, html, json].map((handler) => request(handler, 'POST')))
    .then(([page, fragment, data]) => {
      for (const response of [page, fragment]) {
        assert.equal(response.status, 405);
        assert.equal(response.headers['Content-Type'], 'text/html');
        assert.equal(response.body, 'method not allowed');
      }
      assert.equal(data.status, 405);
      assert.equal(data.headers['Content-Type'], 'application/json');
      assert.equal(data.headers['Access-Control-Allow-Origin'], '*');
      assert.deepEqual(JSON.parse(data.body), { error: 'method not allowed' });
    });
});

// Exercise the real unfurl.js parser without depending on a public website.
function preview(t, status) {
  const site = createServer((req, res) => {
    res.writeHead(status, { 'Content-Type': 'text/html' });
    res.end('<html><head><title>Local news</title></head></html>');
  });
  t.after(() => site.close());
  site.listen(0, '127.0.0.1');
  return once(site, 'listening').then(() => {
    const target = 'http://127.0.0.1:' + site.address().port + '/post?a=1&b=2';
    const url = '/?url=' + encodeURIComponent(target);
    return Promise.all([
      target,
      request(frontend, 'GET', url),
      request(html, 'GET', url),
      request(json, 'GET', url),
    ]);
  });
}

test('the page links to both APIs and embeds the same preview', { timeout: 5000 }, (t) => {
  return preview(t, 200).then(([target, page, fragment, data]) => {
    assert.equal(page.status, 200);
    assert.equal(fragment.status, 200);
    assert.equal(data.status, 200);
    assert.equal(JSON.parse(data.body).title, 'Local news');
    assert.ok(fragment.body.includes('<a href="' + target + '">Local news</a>'));
    assert.ok(page.body.includes(fragment.body));
    assert.ok(page.body.includes('/api/html?url=' + encodeURIComponent(target)));
    assert.ok(page.body.includes('/api/json?url=' + encodeURIComponent(target)));
  });
});

test('a failed lookup shows the error in HTML and returns a JSON error', { timeout: 5000 }, (t) => {
  return preview(t, 404).then(([, page, fragment, data]) => {
    assert.equal(page.status, 200);
    assert.equal(fragment.status, 200);
    assert.equal(data.status, 500);
    const error = JSON.parse(data.body);
    assert.equal(error.info.httpStatus, 404);
    assert.ok(error.name);
    assert.ok(fragment.body.includes(error.name));
    assert.ok(page.body.includes(fragment.body));
  });
});
