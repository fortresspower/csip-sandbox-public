import { expect, it, vi } from 'vitest';
import { SubscriptionClient, subscriptionData, type CsipTransport, ResourceClient, MemorySessionStore } from '../src/index.js';

const origin = 'https://grid.invalid';
const ns = 'xmlns="urn:ieee:std:2030.5:ns"';
const proposed = { resource: '/devices', callback: 'https://client.invalid/notice?a=b&x=y', limit: 0 };
const page = (id: number) => `<SubscriptionList ${ns} href="/s" results="1" all="2"><Subscription href="/s/${id}">
<subscribedResource>/devices</subscribedResource><encoding>0</encoding><level>+S1</level><limit>0</limit>
<notificationURI>https://client.invalid/notice?a=b&amp;x=y</notificationURI></Subscription></SubscriptionList>`;
function fixture() {
  const request = vi.fn(async () => ({ status: 200, body: page(1), headers: {} }));
  return { request, client: () => new SubscriptionClient({ origin, request } as unknown as CsipTransport, '/s') };
}
it('observes actual inventory on both 200 and cached 304', async () => {
  const body = `<EndDeviceList ${ns} href="/devices" all="1" results="1" subscribable="3"><EndDevice href="/d" subscribable="2">
  <lFDI>${'1'.repeat(40)}</lFDI><sFDI>12</sFDI><SubscriptionListLink href="/s"/></EndDevice></EndDeviceList>`;
  const request = vi.fn().mockResolvedValueOnce({status:200,body,headers:{etag:'e'}}).mockResolvedValueOnce({status:304,headers:{}});
  const onRead = vi.fn();
  const reader = new ResourceClient({transport: {origin,request} as unknown as CsipTransport, store:new MemorySessionStore(),onRead});
  await reader.endDevices('/devices');
  await reader.endDevices('/devices');
  expect(onRead.mock.calls).toEqual([[origin+'/devices?l=500',body],[origin+'/devices?l=500',body]]);
  expect(subscriptionData(body)).toMatchObject([{type:'EndDeviceList',marked:true,all:1},{type:'EndDevice',marked:false,list:'/s',sfdi:'12'}]);
});
it('walks the complete collection with redirects disabled', async () => {
  const {request,client} = fixture();
  request.mockResolvedValueOnce({status:200, body:page(1),headers:{}}).mockResolvedValueOnce({status:200,body:page(2),headers:{}});
  expect(await client().list()).toEqual([1,2].map(i=>({...proposed,location:origin+'/s/'+i})));
  expect(request).toHaveBeenLastCalledWith('GET',origin+'/s?s=1&l=255',expect.objectContaining({noRedirect:true}));
});
it('never returns a partial, duplicate or malformed collection', async () => {
  const {request,client} = fixture();
  await expect(client().list()).rejects.toThrow();
  for (const body of [page(2).replace('all="2"', 'all="3"'),page(2).replace('results="1"', 'results="0"'), '<bad',
    page(2).replace('/s/2','https://away.invalid/s/2'), page(2).replace('<limit>0','<limit>-1')]) {
    request.mockResolvedValueOnce({status:200,body:page(1),headers:{}}).mockResolvedValueOnce({status:200,body,headers:{}});
    await expect(client().list()).rejects.toThrow();
  }
});
it('POSTs escaped schema children in order and deletes only a member', async () => {
  const {request,client} = fixture();
  for (const status of [201,204]) {
    request.mockResolvedValueOnce({status,body:'',headers:{location:'/s/1'}});
    expect(await client().post(proposed)).toBe(origin+'/s/1');
    expect(request).toHaveBeenLastCalledWith('POST',origin+'/s',expect.objectContaining({noRedirect:true,
      body:expect.stringMatching(/<subscribedResource>\/devices<[^]*<encoding>0<[^]*<level>\+S1<[^]*<limit>0<[^]*a=b&amp;x=y/)}));
  }
  const owner = (callback: string) => ({status:200,headers:{},body:
    '<Subscription '+ns+' href="/s/1"><notificationURI>'+callback+'</notificationURI></Subscription>'});
  request.mockResolvedValueOnce(owner('https://other.invalid/callback'));
  await client().remove(origin+'/s/1', 'https://client.invalid/notice');
  expect(request).toHaveBeenLastCalledWith('GET',origin+'/s/1',expect.objectContaining({noRedirect:true}));
  request.mockResolvedValueOnce(owner('https://client.invalid/notice')).mockResolvedValueOnce({status:204,body:'',headers:{}});
  await client().remove(origin+'/s/1','https://client.invalid/notice');
  expect(request).toHaveBeenLastCalledWith('DELETE',origin+'/s/1',expect.objectContaining({noRedirect:true}));
  await expect(client().remove('/else','https://client.invalid/notice')).rejects.toThrow();
  expect(request).toHaveBeenCalledTimes(5);
});
it('refuses redirect, missing, deceptive, foreign and out-of-collection Locations', async () => {
  const {request,client} = fixture();
  for (const location of ['', '//grid.invalid/s/x','https://away.invalid/s/x','http://grid.invalid/s/x','/s/../x','/s/%2E%2e/x',
    '/s/x#x','https://a@grid.invalid/s/x','/sibling/1','/s/1%2f2','/s/1\\2']) {
    request.mockResolvedValueOnce({status:201,body:'',headers:{location}});
    await expect(client().post(proposed)).rejects.toThrow();
  }
  request.mockResolvedValueOnce({status:302,body:'',headers:{location:'/s/1'}});
  await expect(client().post(proposed)).rejects.toMatchObject({status:302});
});

it('preserves a trailing slash for list requests and relative Locations', async () => {
  const request = vi.fn().mockResolvedValueOnce({ status: 200, body:
    '<SubscriptionList '+ns+' href="/s/" all="0" results="0"/>', headers: {} })
    .mockResolvedValueOnce({ status: 201, headers: { location: '1' } });
  const c = new SubscriptionClient({ origin, request }, '/s/');
  await c.list();
  expect(await c.post(proposed)).toEqual(origin+'/s/1');
  expect(request.mock.calls.map(call => call[1])).toEqual([origin+'/s/?s=0&l=255',origin+'/s/']);
});

it('returns no partial list past 2000 pages', async () => {
  let calls = 0;
  const request = vi.fn(async () => ({status: 200, headers: {}, body: page(++calls).replace('all="2"', 'all="2001"')}));
  await expect(new SubscriptionClient({ origin, request }, '/s').list()).rejects.toThrow();
  expect(calls).toBe(2000);
}, 15000);

it('verifies the retained member against a fresh read before duplicate removal', async () => {
  const { request, client } = fixture();
  const xml = page(1).replace(/<SubscriptionList[^>]*><Subscription /, '<Subscription '+ns+' ').replace('</SubscriptionList>', '');
  for (const body of [xml, xml.replace('>0</limit>', '>1</limit>'), xml.replace('/devices', '/other'), xml.replace('+S1', '+S2')]) {
    request.mockResolvedValueOnce({status:200,body,headers:{}});
    expect(await client().matches({...proposed, location:origin+'/s/1'})).toBe(body === xml);
  }
});

it('recognizes exact same-origin references in list and member reads', async () => {
  for (const ref of [origin+'/devices', origin+'/devices/', 'https://other.invalid/devices']) {
    const {request,client}=fixture();
    const body=page(1).replace('/devices',ref).replace('all="2"','all="1"');
    request.mockResolvedValueOnce({status:200,body,headers:{}});
    const [entry]=await client().list();
    expect(entry.resource==='/devices').toBe(ref===origin+'/devices');
    request.mockResolvedValueOnce({status:200,body:body.replace(/<SubscriptionList[^>]*><Subscription /,'<Subscription '+ns+' ').replace('</SubscriptionList>',''),headers:{}});
    expect(await client().matches({...proposed,location:origin+'/s/1'})).toBe(ref===origin+'/devices');
  }
});

it('reads unsigned decimal markings by value',()=>{
  for(const mark of ['01','+1','003','2','0x1','1e0'])
    expect(subscriptionData(`<EndDeviceList ${ns} subscribable="${mark}" all="0" results="0"/>`)[0].marked).toBe(['01','+1','003'].includes(mark));
});
