"""Generation core: image preparation, backends and the job orchestrator.

Modules are intentionally not re-exported here. Importing ``vixel.gen`` must
stay cheap (no Pillow work, no MLX import) and must not require the stream-core
modules, so callers import the concrete module they need:

* :mod:`vixel.gen.preprocess` — ``preprocess_image`` / ``PreprocessError``
* :mod:`vixel.gen.fake` — recorded-trace demo backend
* :mod:`vixel.gen.mlx_backend` — lazy MLX Unlimited-SVG backend
* :mod:`vixel.gen.worker` — ``GeneratorService`` and ``JobHandle``
"""
