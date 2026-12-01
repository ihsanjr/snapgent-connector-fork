# Intro video source

The 44-second intro in the main README (`docs/assets/intro.mp4`, `docs/assets/intro.gif`) is a
[HyperFrames](https://hyperframes.heygen.com/) project: plain HTML scenes in `compositions/`, timed
with `data-*` attributes and animated with GSAP. Every UI image in `assets/` is cropped from a real
session (logged-out ChatGPT, a demo project, the bridge on 127.0.0.1).

```bash
cd docs/video
npx hyperframes check            # lint, layout, contrast
npx hyperframes preview          # edit in the browser
npx hyperframes render -o ../assets/intro.mp4
ffmpeg -i ../assets/intro.mp4 -vf "fps=10,scale=800:-1:flags=lanczos,split[a][b];[a]palettegen=max_colors=128[p];[b][p]paletteuse=dither=bayer:bayer_scale=4" -loop 0 ../assets/intro.gif
```

`SPEC.md` is the shot plan; `REVIEW.md` lists what was checked and fixed.
