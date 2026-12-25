"""Verify one selected wall tile survives player video-element replacement."""

import asyncio
import json
import tempfile
from pathlib import Path

from playwright.async_api import async_playwright

from scripts.browser_config import BROWSER, VIDEO_FLAGS, browser_environment
from scripts.browser_helper import install
from tests.dashboard import wait

ROOT = Path(__file__).resolve().parents[1]


async def wait_panel(page, expression):
    try:
        await wait(page, expression)
    except Exception as error:
        state = await page.locator("#local-nvidia-vsr").evaluate(
            "p=>({dataset:{...p.dataset},status:p.shadowRoot.querySelector('#status').textContent})"
        )
        raise RuntimeError(f"{expression}: {state}") from error


async def main():
    with tempfile.TemporaryDirectory(
        prefix="video-wall-", dir=ROOT / ".state"
    ) as profile:
        install(profile)
        async with async_playwright() as playwright:
            context = await playwright.chromium.launch_persistent_context(
                profile,
                executable_path=BROWSER,
                headless=False,
                ignore_default_args=["--disable-extensions"],
                args=[
                    f"--load-extension={ROOT / 'extension'}",
                    "--ozone-platform=wayland",
                    "--disable-features=Vulkan",
                    *VIDEO_FLAGS,
                ],
                env=browser_environment(),
                viewport={"width": 1400, "height": 850},
            )
            try:
                page = context.pages[0]
                await page.goto("http://127.0.0.1:8730/")
                await wait(page, "document.querySelector('video')?.readyState>=2")
                await page.evaluate("""async () => {
                    const source=document.querySelector('video'),wall=document.createElement('div');
                    wall.id='wall';wall.style.cssText='display:flex;gap:12px;position:relative';
                    for(const id of ['left','right']){
                        const player=document.createElement('div');
                        player.className='html5-video-player';
                        player.style.cssText='position:relative;width:600px;height:338px';
                        const video=source.cloneNode();
                        video.id=id;video.src='/demo.mp4';video.muted=true;video.loop=true;
                        video.style.cssText='width:600px;height:338px;display:block';
                        player.append(video);wall.append(player);
                    }
                    document.body.replaceChildren(wall);
                    await Promise.all([...wall.querySelectorAll('video')].map(v=>v.play()));
                }""")
                await page.locator("#local-nvidia-vsr").evaluate(
                    "p=>p.shadowRoot.querySelector('#toggle').click()"
                )
                await wait_panel(
                    page,
                    "document.querySelector('#local-nvidia-vsr').dataset.videoId==='left' && Number(document.querySelector('#local-nvidia-vsr').dataset.frames)>3",
                )
                left = await page.locator("#local-nvidia-vsr").evaluate(
                    "p=>({id:p.dataset.videoId,frames:Number(p.dataset.frames),active:p.dataset.active})"
                )

                await page.locator("#right").click(position={"x": 200, "y": 150})
                await wait_panel(
                    page,
                    "document.querySelector('#local-nvidia-vsr').dataset.videoId==='right' && Number(document.querySelector('#local-nvidia-vsr').dataset.frames)>3",
                )
                right = await page.locator("#local-nvidia-vsr").evaluate(
                    "p=>({id:p.dataset.videoId,frames:Number(p.dataset.frames),active:p.dataset.active})"
                )

                await page.evaluate("""async () => {
                    const old=document.querySelector('#right'),parent=old.parentElement,replacement=old.cloneNode();
                    replacement.id='right-new';replacement.muted=true;replacement.loop=true;
                    old.remove();parent.append(replacement);await replacement.play();
                }""")
                await wait_panel(
                    page,
                    "document.querySelector('#local-nvidia-vsr').dataset.videoId==='right-new' && Number(document.querySelector('#local-nvidia-vsr').dataset.frames)>3",
                )
                replaced = await page.locator("#local-nvidia-vsr").evaluate(
                    "p=>({id:p.dataset.videoId,frames:Number(p.dataset.frames),active:p.dataset.active,status:p.dataset.status})"
                )
                report = {
                    "left": left,
                    "selected_right": right,
                    "replacement": replaced,
                }
                assert (
                    left["active"] == right["active"] == replaced["active"] == "true"
                ), report
                (ROOT / "artifacts/video-wall.json").write_text(
                    json.dumps(report, indent=2) + "\n"
                )
                print(json.dumps(report, indent=2))
            finally:
                await context.close()


if __name__ == "__main__":
    asyncio.run(main())
