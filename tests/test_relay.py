"""Verify actual HTTP audio, redirects, HEAD and ranges through the relay."""
import importlib.util
from pathlib import Path
import unittest

from aiohttp import ClientSession, web
from aiohttp.test_utils import TestServer


class RelayTest(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        spec=importlib.util.spec_from_file_location('ym_relay',Path(__file__).resolve().parents[1]/'custom_components/yandex_music_chaos/relay.py')
        module=importlib.util.module_from_spec(spec);spec.loader.exec_module(module)
        self.relay=module.relay_audio
        self.audio=bytes(range(256))*4096
        self.requests=[]
        async def redirect(request):raise web.HTTPFound('/audio')
        async def audio(request):
            self.requests.append((request.method,request.headers.get('Range')))
            value=request.headers.get('Range')
            if value=='bytes=9999999-':
                return web.Response(status=416,headers={'Content-Range':f'bytes */{len(self.audio)}'})
            if value:
                start,end=value[6:].split('-');start=int(start);end=int(end) if end else len(self.audio)-1
                return web.Response(status=206,body=self.audio[start:end+1],headers={'Content-Range':f'bytes {start}-{end}/{len(self.audio)}'},content_type='application/octet-stream')
            return web.Response(body=self.audio,content_type='application/octet-stream')
        async def unavailable(request):return web.Response(status=403)
        app=web.Application();app.router.add_get('/redirect',redirect);app.router.add_get('/audio',audio);app.router.add_get('/unavailable',unavailable)
        self.upstream=TestServer(app);await self.upstream.start_server()
        self.session=ClientSession()
        async def relay(request):
            url=self.upstream.make_url('/unavailable' if request.path=='/denied' else '/redirect')
            return await self.relay(request,str(url),self.session)
        app=web.Application();app.router.add_get('/track.mp3',relay);app.router.add_get('/denied',relay)
        self.server=TestServer(app);await self.server.start_server()

    async def asyncTearDown(self):
        await self.server.close();await self.session.close();await self.upstream.close()

    async def test_full_track_has_mpeg_type_and_exact_bytes(self):
        async with self.session.get(self.server.make_url('/track.mp3')) as r:
            self.assertEqual(r.status,200);self.assertEqual(r.headers['Content-Type'],'audio/mpeg')
            self.assertEqual(int(r.headers['Content-Length']),len(self.audio))
            self.assertEqual(await r.read(),self.audio)

    async def test_seek_range_head_and_unsatisfiable_range(self):
        async with self.session.get(self.server.make_url('/track.mp3'),headers={'Range':'bytes=1000-1999'}) as r:
            self.assertEqual(r.status,206);self.assertEqual(r.headers['Content-Range'],f'bytes 1000-1999/{len(self.audio)}')
            self.assertEqual(await r.read(),self.audio[1000:2000])
        async with self.session.head(self.server.make_url('/track.mp3')) as r:
            self.assertEqual(r.status,200);self.assertEqual(await r.read(),b'')
            self.assertEqual(int(r.headers['Content-Length']),len(self.audio))
        self.assertIn(('HEAD',None),self.requests)
        async with self.session.get(self.server.make_url('/track.mp3'),headers={'Range':'bytes=9999999-'}) as r:
            self.assertEqual(r.status,416);self.assertEqual(r.headers['Content-Range'],f'bytes */{len(self.audio)}')

    async def test_upstream_failure_is_not_audio_or_redirect(self):
        async with self.session.get(self.server.make_url('/denied')) as r:
            self.assertEqual(r.status,502)


if __name__=='__main__':unittest.main()
