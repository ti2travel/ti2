/* globals afterEach beforeEach describe it expect jest */
const axios = require('axios');
const MockAdapter = require('axios-mock-adapter');
const { logOutboundRequests } = require('../request-log');

describe('outbound request log', () => {
  let client;
  let log;

  beforeEach(() => {
    client = axios.create({ headers: { requestId: 'request-1' } });
    logOutboundRequests(client);
    new MockAdapter(client).onAny().reply(200, {});
    log = jest.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => { log.mockRestore(); });

  const lines = () => log.mock.calls.map(([line]) => line);

  it('logs which request goes where', async () => {
    await client.post('https://booking.example.test/api', '<Request />');
    expect(lines()).toHaveLength(1);
    expect(JSON.parse(lines()[0])).toEqual({
      type: 'outbound', requestId: 'request-1', method: 'POST', url: 'https://booking.example.test/api',
    });
  });

  it.each([
    ['an XML body', { method: 'post', data: '<Request><Password>private-value</Password></Request>' }],
    ['a JSON body', { method: 'post', data: { credentials: { cookies: [{ value: 'private-value' }] } } }],
    ['headers', { method: 'get', headers: { Authorization: 'private-value', Cookie: 'private-value', 'X-Api-Key': 'private-value' } }],
    ['params', { method: 'get', params: { apiKey: 'private-value' } }],
    ['a query string', { method: 'get', url: 'https://booking.example.test/api?apiKey=private-value#private-value' }],
    ['user information in the url', { method: 'get', url: 'https://private-value:private-value@booking.example.test/api' }],
  ])('keeps credentials in %s out of the log', async (_name, request) => {
    await client({ url: 'https://booking.example.test/api', ...request });
    expect(lines()).toHaveLength(1);
    expect(lines()[0]).not.toContain('private-value');
    expect(JSON.parse(lines()[0]).url).toBe('https://booking.example.test/api');
  });

  it('includes the base url and never stops a request that it cannot describe', async () => {
    await client.get('/bookings?apiKey=private-value', { baseURL: 'https://booking.example.test/api' });
    await client.get('/no-host?apiKey=private-value');
    expect(lines().map(line => JSON.parse(line).url)).toEqual(['https://booking.example.test/api/bookings', undefined]);
  });
});
