# -*- coding: utf-8 -*-
"""
يجهّز نموذجَي اللهجات لتطبيق "صوت إلى نص" ويرفعهما على حسابك في Hugging Face.

ما يفعله:
1. ينزّل الملفات الأصلية (مفتوحة المصدر، رخصة Apache-2.0) من Hugging Face.
2. يضغط النماذج إلى 8-bit حتى تصبح مناسبة للهاتف.
3. ينشئ مستودعين على حسابك ويرفع الملفات إليهما:
   <اسمك>/sawt-dialect-small  (~300MB)
   <اسمك>/sawt-dialect-turbo  (~890MB)

قبل التشغيل:  hf auth login   (مرة واحدة، يحفظ المفتاح على جهازك فقط)
التشغيل:      python build_models.py
"""
import os
import shutil
import sys

import numpy as np
import onnx
from onnx import numpy_helper
from onnxruntime.quantization import QuantType, quantize_dynamic
from huggingface_hub import HfApi, hf_hub_download

WORK = os.path.abspath(os.environ.get("SAWT_WORK", "sawt_build"))
api = HfApi(token=os.environ.get("HF_TOKEN"))  # على Hugging Face Spaces يُقرأ المفتاح من الأسرار
DRY = os.environ.get("SAWT_DRY") == "1"  # للتجربة: تجهيز بدون رفع
USER = "test" if DRY else api.whoami()["name"]
print(f"حساب Hugging Face: {USER}")


def get(repo, filename, dest):
    """ينزّل ملفاً واحداً وينسخه إلى dest."""
    path = hf_hub_download(repo, filename)
    os.makedirs(os.path.dirname(dest), exist_ok=True)
    shutil.copyfile(path, dest)
    return dest


def get_with_data(repo, onnx_name, data_name, dest_dir):
    """ينزّل ملف onnx مع ملف بياناته الخارجي في المجلد نفسه."""
    for f in (onnx_name, data_name):
        get(repo, f, os.path.join(dest_dir, os.path.basename(f)))
    return os.path.join(dest_dir, os.path.basename(onnx_name))


def quantize_decoder(src, dst):
    """يقلب جدول الكلمات مسبقاً (إن لزم) ثم يضغط كل أوزان المفكك إلى 8-bit."""
    m = onnx.load(src)
    inits = {t.name: t for t in m.graph.initializer}
    renamed = {}

    def find(g):
        for n in g.node:
            if n.op_type == "Transpose" and n.input[0] in inits and "embed_tokens" in n.input[0]:
                renamed[n.output[0]] = n.input[0] + "_T"
            for a in n.attribute:
                if a.g.node:
                    find(a.g)

    find(m.graph)
    for out, new in set(renamed.items()):
        base = new[:-2]
        if new not in inits:
            arr = np.ascontiguousarray(numpy_helper.to_array(inits[base]).T)
            m.graph.initializer.append(numpy_helper.from_array(arr, new))
            inits[new] = None

    def walk(g):
        keep = []
        for n in g.node:
            if n.op_type == "Transpose" and n.output[0] in renamed:
                continue
            for i, x in enumerate(n.input):
                if x in renamed:
                    n.input[i] = renamed[x]
            for a in n.attribute:
                if a.g.node:
                    walk(a.g)
            keep.append(n)
        del g.node[:]
        g.node.extend(keep)

    walk(m.graph)
    tmp = os.path.join(WORK, "tmp_decoder.onnx")
    onnx.save_model(m, tmp, save_as_external_data=True, location="tmp_decoder.onnx_data")
    del m
    os.makedirs(os.path.dirname(dst), exist_ok=True)
    quantize_dynamic(tmp, dst, weight_type=QuantType.QUInt8,
                     op_types_to_quantize=["MatMul", "Gather"],
                     extra_options={"EnableSubgraph": True})
    os.remove(tmp)
    os.remove(os.path.join(WORK, "tmp_decoder.onnx_data"))


README = """---
license: apache-2.0
language: ar
library_name: transformers.js
pipeline_tag: automatic-speech-recognition
base_model: {base}
---
# {name}

نسخة مضغوطة (8-bit، ONNX) من [{base}](https://huggingface.co/{base}) لتطبيق "صوت إلى نص".
تعمل داخل المتصفح بمكتبة Transformers.js. الأوزان الأصلية والتدريب من أصحاب النموذج الأصلي.

ONNX source: [{onnx_src}](https://huggingface.co/{onnx_src})
"""


def upload(folder, name, base, onnx_src):
    repo = f"{USER}/{name}"
    with open(os.path.join(folder, "README.md"), "w", encoding="utf-8") as f:
        f.write(README.format(name=name, base=base, onnx_src=onnx_src))
    if DRY:
        print(f"(تجربة) جاهز للرفع: {folder}")
        return
    api.create_repo(repo, repo_type="model", exist_ok=True)
    print(f"رفع {repo} ...")
    api.upload_folder(folder_path=folder, repo_id=repo, repo_type="model")
    print(f"تم: https://huggingface.co/{repo}")


def build_small():
    out = os.path.join(WORK, "sawt-dialect-small")
    src = "onnx-community/whisper-small-arabic-dialectal-v2-ONNX"
    base = "oddadmix/whisper-small-arabic-dialectal-v2"
    print("1/2 نموذج اللهجات الخفيف: تنزيل ...")
    for f in ("config.json", "generation_config.json", "preprocessor_config.json"):
        get(src, f, os.path.join(out, f))
    for f in ("tokenizer.json", "tokenizer_config.json"):
        get(base, f, os.path.join(out, f))
    get(src, "onnx/encoder_model_quantized.onnx", os.path.join(out, "onnx", "encoder_model_quantized.onnx"))
    dec = get(src, "onnx/decoder_model_merged.onnx", os.path.join(WORK, "src_small", "decoder_model_merged.onnx"))
    print("1/2 ضغط ...")
    quantize_decoder(dec, os.path.join(out, "onnx", "decoder_model_merged_quantized.onnx"))
    upload(out, "sawt-dialect-small", base, src)


def build_turbo():
    out = os.path.join(WORK, "sawt-dialect-turbo")
    src = "OpenVoiceOS-Model-Exports/whisper-large-v3-turbo-arabic-dialectal-v2-onnx"
    base = "oddadmix/whisper-large-v3-turbo-arabic-dialectal-v2"
    print("2/2 نموذج اللهجات المتقدم: تنزيل (حوالي 1.4GB) ...")
    for f in ("config.json", "generation_config.json", "preprocessor_config.json"):
        get(src, "fp32/" + f, os.path.join(out, f))
    for f in ("tokenizer.json", "tokenizer_config.json"):
        get(base, f, os.path.join(out, f))
    # المشفّر: نسخة 8-bit الجاهزة، تُحفظ كملف واحد
    enc = get_with_data(src, "int8/encoder_model_int8.onnx", "int8/encoder_model_int8.onnx.data",
                        os.path.join(WORK, "src_turbo_enc"))
    m = onnx.load(enc)
    os.makedirs(os.path.join(out, "onnx"), exist_ok=True)
    onnx.save_model(m, os.path.join(out, "onnx", "encoder_model_quantized.onnx"))
    del m
    # المفكك: من النسخة الكاملة، ثم ضغط 8-bit
    dec = get_with_data(src, "fp32/decoder_model_merged.onnx", "fp32/decoder_model_merged.onnx_data",
                        os.path.join(WORK, "src_turbo_dec"))
    print("2/2 ضغط ...")
    quantize_decoder(dec, os.path.join(out, "onnx", "decoder_model_merged_quantized.onnx"))
    upload(out, "sawt-dialect-turbo", base, src)


if __name__ == "__main__":
    os.makedirs(WORK, exist_ok=True)
    which = sys.argv[1] if len(sys.argv) > 1 else "all"
    if which in ("all", "small"):
        build_small()
    if which in ("all", "turbo"):
        build_turbo()
    print(f"\nانتهى. اسم حسابك الذي يحتاجه التطبيق: {USER}")
