import http from 'k6/http';
import exec from 'k6/execution';

const spike = __ENV.SPIKE === '1';
export const options = {
  discardResponseBodies: true,
  scenarios: { traffic: {
    executor: 'constant-arrival-rate', rate: spike ? 3000 : 1000, timeUnit: '1s',
    duration: spike ? '5s' : '30s', preAllocatedVUs: 400,
  } },
  thresholds: {
    http_req_failed: ['rate<0.001'],
    dropped_iterations: ['count==0'],
    'http_req_duration{route:feed}': ['p(95)<100'],
    'http_req_duration{route:search}': ['p(95)<200'],
    'http_req_duration{route:detail}': ['p(95)<200'],
    'http_req_duration{route:view}': ['p(95)<200'],
  },
};

export default function () {
  const i = exec.scenario.iterationInTest;
  const slot = i % 20;
  const route = slot < 12 ? 'feed' : slot < 16 ? 'search' : slot < 19 ? 'detail' : 'view';
  const id = 'aaaaaaaa-aaaa-4aaa-8aaa-' + String(1 + Math.floor(i / 20) % 100).padStart(12, '0');
  const path = route === 'feed' ? '/feed?limit=25' : route === 'search' ? '/feed?q=event&limit=10'
    : '/notices/' + id + (route === 'view' ? '/view' : '');
  // Simulate 4093 clients behind one trusted local proxy, retaining real rate limits.
  const client = i % 4093;
  http.request(route === 'view' ? 'POST' : 'GET', 'http://127.0.0.1:3000' + path, null, {
    headers: { 'X-Forwarded-For': `10.0.${client >> 8}.${client & 255}` },
    tags: { route, name: route }, redirects: 0, timeout: '3s',
    responseCallback: http.expectedStatuses(route === 'view' ? 202 : 200),
  });
}
