import ast
import asyncio
import json
import logging
import os
from pathlib import Path
from types import SimpleNamespace
import traceback
import unittest


ROOT = Path(__file__).resolve().parents[1]
INTEGRATION = ROOT / "custom_components" / "yandex_music_chaos"


class StaticContractTest(unittest.TestCase):
    def test_manifest_and_translations_are_valid(self):
        manifest = json.loads((INTEGRATION / "manifest.json").read_text(encoding="utf-8"))
        strings = json.loads((INTEGRATION / "strings.json").read_text(encoding="utf-8"))
        self.assertEqual(manifest["domain"], "yandex_music_chaos")
        self.assertIn("config", strings)
        self.assertIn("user", strings["config"]["step"])

    def test_backend_is_parseable_and_does_not_serve_package_root(self):
        for path in (INTEGRATION / "__init__.py", INTEGRATION / "api.py", INTEGRATION / "yandex.py"):
            ast.parse(path.read_text(encoding="utf-8"), filename=str(path))
        init = (INTEGRATION / "__init__.py").read_text(encoding="utf-8")
        self.assertIn(' / "www"', init)
        self.assertNotIn("Path(__file__).parent\n", init)

    def test_panel_contains_outputs_and_volume_contract(self):
        panel = (INTEGRATION / "www" / "panel.js").read_text(encoding="utf-8")
        for marker in ("ym-station", "ym-volume", "volume_set", '"seek"', "data-station", "is_yandex_station", "ym-sources-dialog"):
            self.assertIn(marker, panel)
        self.assertNotIn("access_token", panel)

    def test_status_fallback_returns_error_when_account_fetch_fails(self):
        tree=ast.parse((INTEGRATION / "api.py").read_text(encoding="utf-8"))
        status=next(node for node in tree.body if isinstance(node,ast.ClassDef) and node.name=="StatusView")
        class BaseView:
            def service(self,request):return request.app["service"]
        namespace={"_BaseView":BaseView,"API_PREFIX":"/api","DOMAIN":"test","os":os,"traceback":traceback,
                   "_LOGGER":logging.getLogger("test.status"),
                   "_json":lambda data,status=200:{"data":data,"status":status},
                   "_players":lambda hass,service:[{"entity_id":"media_player.one"}],
                   "_playback":lambda service:{"queue":[]}}
        exec(compile(ast.Module(body=[status],type_ignores=[]),"api.py","exec"),namespace)
        secret="https://cdn.example/audio?token=sentinel-secret-token"
        class FailingService:
            async def account(self):raise RuntimeError(secret)
        with self.assertLogs("test.status",level="ERROR") as captured:
            response=asyncio.run(namespace["StatusView"]().get(SimpleNamespace(app={"service":FailingService(),"hass":object()})))
        self.assertEqual(response["status"],200)
        self.assertFalse(response["data"]["authorized"])
        self.assertEqual(response["data"]["error"],"Не удалось получить состояние Яндекс Музыки")
        self.assertEqual(response["data"]["players"],[{"entity_id":"media_player.one"}])
        self.assertNotIn(secret,response["data"]["error"])
        self.assertNotIn(secret,"\n".join(captured.output))
        self.assertIn("RuntimeError",captured.output[0])
        self.assertIn("api.py",captured.output[0])


if __name__ == "__main__":
    unittest.main()
