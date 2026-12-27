# Services

| Folder | What it is |
| --- | --- |
| [`xwib`](xwib) | Add a guest portal to any project. Includes the [partner kit](xwib/partner), an independent visit broker and a runnable two-world example. |
| [`clipper-modal`](clipper-modal) | The GPU worker behind CLIPS: finds the moments worth clipping in a long video, reframes and captions them, and imports videos from a link. Runs on [Modal](https://modal.com), built on [OpenShorts](https://github.com/mutonby/openshorts) (MIT). |
| [`computer-gateway`](computer-gateway) | The only way out of a Backroom's computer: it lets named sites through and adds keys on the way. Being built with the computer host: see [its README](computer-gateway/README.md). |
| [`computer-host`](computer-host) | The service that will run a computer for every Backroom, beside [virtax](https://github.com/boxd-sh/virtax). Being built: see [its README](computer-host/README.md) for what works. |

SPAWN's Backroom agent runtime is in [`../agents/backroom-runtime`](../agents/backroom-runtime).

## Run the clipper's tests

Use Python 3.11 (the version CI runs) with an active virtual environment:

```sh
cd services/clipper-modal
python -m pip install -r requirements-test.txt
python -m unittest discover -s tests
```

You also need `ffmpeg`, `ffprobe` and the DejaVu fonts (`apt-get install ffmpeg fonts-dejavu-core` on Debian or Ubuntu). The tests never call Modal or a model.

The clipper is not deployed from this repository. Its README explains how SPAWN signs requests to it, what it refuses (social auto-publishing, dubbing, billing), and how link import is restricted.
