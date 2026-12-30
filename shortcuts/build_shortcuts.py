#!/usr/bin/env python3
"""Build, validate, and sign JotLedger iOS 27 Shortcuts (.shortcut).

Zero-dependency Python 3.10+ builder that generates:
  1. 记个账 JotLedger.shortcut       — All-in-one vCard Menu Hub (receipt, voice, text, usage, config)
  2. 记个账 Apple Pay 自动记账.shortcut — Silent background Wallet Transaction automation

Security & iOS 27 Architecture:
  - Zero hardcoded secrets: credentials are collected once via Apple Import Questions
    and persisted in iCloud Drive: Shortcuts/JotLedger/config.json.
  - Shared config: both shortcuts read the same config.json, so updating/re-importing
    a newer .shortcut release never wipes saved credentials.
  - Temp staging: media/payloads are staged in Shortcuts/JotLedger/tmp/ before upload
    for offline recovery and debugging.
  - Visual UX: custom 80x80 rounded-square PNG icons rendered with pure stdlib PNG
    encoder and embedded in vCard 3.0 menu items.
"""

from __future__ import annotations

import argparse
import base64
import hashlib
import json
import math
import plistlib
import re
import struct
import subprocess
import sys
import urllib.error
import urllib.request
import uuid
import zlib
from pathlib import Path
from typing import Any

OBJ_REPLACEMENT = "\ufffc"
CLIENT_VERSION = "4018.0.4"
MIN_CLIENT_VERSION = 900
HUBSIGN_ORIGIN = "https" + "://routinehub.co"
DEFAULT_EXAMPLE_URL = "https" + "://ledger.example.com"


# ---------------------------------------------------------------------------
# Pure-Python 80x80 Rounded-Square Icon PNG Renderer (zero external deps)
# ---------------------------------------------------------------------------

def _png_chunk(tag: bytes, data: bytes) -> bytes:
    return (
        struct.pack(">I", len(data))
        + tag
        + data
        + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF)
    )


def _encode_rgba_png(width: int, height: int, pixels: bytearray) -> bytes:
    raw = bytearray()
    stride = width * 4
    for y in range(height):
        raw.append(0)  # filter type None
        raw.extend(pixels[y * stride : (y + 1) * stride])
    ihdr = struct.pack(">IIBBBBB", width, height, 8, 6, 0, 0, 0)
    return (
        b"\x89PNG\r\n\x1a\n"
        + _png_chunk(b"IHDR", ihdr)
        + _png_chunk(b"IDAT", zlib.compress(bytes(raw), level=9))
        + _png_chunk(b"IEND", b"")
    )


def _blend(dst: tuple[int, int, int, int], src: tuple[int, int, int, int]) -> tuple[int, int, int, int]:
    sa = src[3] / 255.0
    da = dst[3] / 255.0
    out_a = sa + da * (1.0 - sa)
    if out_a <= 1e-6:
        return (0, 0, 0, 0)
    r = int((src[0] * sa + dst[0] * da * (1.0 - sa)) / out_a)
    g = int((src[1] * sa + dst[1] * da * (1.0 - sa)) / out_a)
    b = int((src[2] * sa + dst[2] * da * (1.0 - sa)) / out_a)
    return (max(0, min(255, r)), max(0, min(255, g)), max(0, min(255, b)), int(out_a * 255))


def _rounded_rect_sdf(px: float, py: float, cx: float, cy: float, hw: float, hh: float, r: float) -> float:
    dx = abs(px - cx) - (hw - r)
    dy = abs(py - cy) - (hh - r)
    return math.hypot(max(dx, 0.0), max(dy, 0.0)) + min(max(dx, dy), 0.0) - r


def render_icon_png(
    top_rgb: tuple[int, int, int],
    bot_rgb: tuple[int, int, int],
    glyph: str,
    size: int = 80,
) -> bytes:
    """Render an 80x80 Apple-style rounded-square gradient icon with a white geometric glyph."""
    pixels = bytearray(size * size * 4)
    half = size / 2.0
    radius = size * 0.24
    pad = size * 0.05

    for y in range(size):
        t = y / max(1, size - 1)
        bg_r = int(top_rgb[0] * (1 - t) + bot_rgb[0] * t)
        bg_g = int(top_rgb[1] * (1 - t) + bot_rgb[1] * t)
        bg_b = int(top_rgb[2] * (1 - t) + bot_rgb[2] * t)
        for x in range(size):
            px, py = x + 0.5, y + 0.5
            d = _rounded_rect_sdf(px, py, half, half, half - pad, half - pad, radius)
            if d > 1.0:
                continue
            alpha = int(max(0.0, min(1.0, 0.5 - d)) * 255)
            col = (bg_r, bg_g, bg_b, alpha)

            # Subtle top highlight for iOS glass depth
            if y < size * 0.45:
                hi = int(28 * (1.0 - y / (size * 0.45)))
                col = _blend(col, (255, 255, 255, hi))

            # Draw crisp white geometric glyph
            nx = (px - half) / (size * 0.34)  # normalized [-1, 1] inside icon
            ny = (py - half) / (size * 0.34)
            fg_alpha = 0

            if glyph == "camera":
                # Camera body + top hump + lens ring
                body = _rounded_rect_sdf(nx, ny, 0.0, 0.12, 0.92, 0.62, 0.22)
                hump = _rounded_rect_sdf(nx, ny, 0.0, -0.52, 0.38, 0.20, 0.10)
                lens = abs(math.hypot(nx, ny - 0.12) - 0.30) - 0.08
                inner = math.hypot(nx, ny - 0.12) - 0.14
                if min(body, hump) <= 0.0:
                    fg_alpha = 245
                    if inner <= 0.0 or (lens > 0.0 and math.hypot(nx, ny - 0.12) < 0.38):
                        fg_alpha = 0
                    if abs(lens) <= 0.08:
                        fg_alpha = 255
            elif glyph == "mic":
                # Microphone capsule + U-stand + stem
                cap = _rounded_rect_sdf(nx, ny, 0.0, -0.22, 0.30, 0.50, 0.30)
                arc_r = math.hypot(nx, ny - 0.02)
                arc = (abs(arc_r - 0.56) <= 0.09) and (ny >= -0.02)
                stem = abs(nx) <= 0.08 and 0.55 <= ny <= 0.88
                base = abs(ny - 0.88) <= 0.08 and abs(nx) <= 0.34
                if cap <= 0.0 or arc or stem or base:
                    fg_alpha = 250
            elif glyph == "text":
                # Document card with 3 crisp lines
                card = _rounded_rect_sdf(nx, ny, 0.0, 0.0, 0.72, 0.84, 0.18)
                if card <= 0.0:
                    fg_alpha = 240
                    line1 = abs(ny + 0.36) <= 0.075 and -0.44 <= nx <= 0.44
                    line2 = abs(ny + 0.02) <= 0.075 and -0.44 <= nx <= 0.44
                    line3 = abs(ny - 0.32) <= 0.075 and -0.44 <= nx <= 0.18
                    if line1 or line2 or line3:
                        fg_alpha = 0
            elif glyph == "chart":
                # 3 ascending bars + baseline
                b1 = _rounded_rect_sdf(nx, ny, -0.52, 0.32, 0.16, 0.42, 0.06)
                b2 = _rounded_rect_sdf(nx, ny, 0.0, 0.06, 0.16, 0.68, 0.06)
                b3 = _rounded_rect_sdf(nx, ny, 0.52, -0.14, 0.16, 0.88, 0.06)
                base = abs(ny - 0.84) <= 0.06 and abs(nx) <= 0.84
                if min(b1, b2, b3) <= 0.0 or base:
                    fg_alpha = 250
            elif glyph == "gear":
                # Gear ring with 8 teeth
                r = math.hypot(nx, ny)
                ang = math.atan2(ny, nx)
                tooth = 0.78 + 0.15 * (1.0 if math.cos(8 * ang) > 0.25 else 0.0)
                if 0.34 <= r <= tooth:
                    fg_alpha = 248
            elif glyph == "refresh":
                # Circular refresh arrow (ring arc + arrowhead)
                r = math.hypot(nx, ny)
                ang = math.atan2(ny, nx)  # [-pi, pi]
                in_arc = 0.44 <= r <= 0.72 and not (-0.85 <= ang <= -0.10)
                # Arrowhead pointing clockwise near top-right (ang ~ -0.10)
                ax, ay = nx - 0.56, ny + 0.28
                in_arrow = (-0.28 <= ax <= 0.22) and (-0.24 <= ay <= 0.26) and (ax + ay <= 0.20) and (ax - ay <= 0.24)
                if in_arc or in_arrow:
                    fg_alpha = 248

            if fg_alpha > 0:
                col = _blend(col, (255, 255, 255, fg_alpha))

            idx = (y * size + x) * 4
            pixels[idx : idx + 4] = bytes(col)

    return _encode_rgba_png(size, size, pixels)


# ---------------------------------------------------------------------------
# Apple Shortcuts Plist Primitives (iOS 26/27 Verified Serialization)
# ---------------------------------------------------------------------------

def new_uuid() -> str:
    return str(uuid.uuid4()).upper()


def var_ref(var_name: str) -> dict[str, Any]:
    return {"Type": "Variable", "VariableName": var_name}


def out_ref(output_uuid: str, output_name: str, aggrandizements: list[dict[str, Any]] | None = None) -> dict[str, Any]:
    ref: dict[str, Any] = {
        "OutputUUID": output_uuid,
        "OutputName": output_name,
        "Type": "ActionOutput",
    }
    if aggrandizements:
        ref["Aggrandizements"] = aggrandizements
    return ref


def ext_input_ref(property_name: str | None = None) -> dict[str, Any]:
    ref: dict[str, Any] = {"Type": "ExtensionInput"}
    if property_name:
        ref["Aggrandizements"] = [
            {
                "PropertyName": property_name,
                "Type": "WFPropertyVariableAggrandizement",
            }
        ]
    return ref


def current_date_ref() -> dict[str, Any]:
    return {
        "Type": "CurrentDate",
        "Aggrandizements": [
            {
                "Type": "WFDateFormatVariableAggrandizement",
                "WFDateFormatStyle": "ISO 8601",
                "WFISO8601IncludeTime": True,
            }
        ],
    }


def token_string(parts: list[str | dict[str, Any]]) -> dict[str, Any]:
    """Build a WFTextTokenString from literal strings and attachment dicts."""
    buf: list[str] = []
    attachments: dict[str, dict[str, Any]] = {}
    pos = 0
    for part in parts:
        if isinstance(part, str):
            buf.append(part)
            pos += len(part)
        else:
            buf.append(OBJ_REPLACEMENT)
            attachments[f"{{{pos}, 1}}"] = part
            pos += 1
    val: dict[str, Any] = {"string": "".join(buf)}
    if attachments:
        val["attachmentsByRange"] = attachments
    return {
        "Value": val,
        "WFSerializationType": "WFTextTokenString",
    }


def token_attachment(ref: dict[str, Any]) -> dict[str, Any]:
    return {
        "Value": ref,
        "WFSerializationType": "WFTextTokenAttachment",
    }


def dict_text_item(key: str, value: str | list[str | dict[str, Any]]) -> dict[str, Any]:
    val_parts = [value] if isinstance(value, str) else value
    return {
        "WFItemType": 0,
        "WFKey": token_string([key]),
        "WFValue": token_string(val_parts),
    }


def dict_file_item(key: str, file_ref: dict[str, Any]) -> dict[str, Any]:
    """File field for WFFormValues (WFItemType = 5)."""
    return {
        "WFItemType": 5,
        "WFKey": token_string([key]),
        "WFValue": {
            "Value": token_attachment(file_ref),
            "WFSerializationType": "WFTokenAttachmentParameterState",
        },
    }


def wf_dict_param(items: list[dict[str, Any]]) -> dict[str, Any]:
    return {
        "Value": {"WFDictionaryFieldValueItems": items},
        "WFSerializationType": "WFDictionaryFieldValue",
    }


class ShortcutBuilder:
    def __init__(self, glyph_number: int = 59761, start_color: int = 4282601983) -> None:
        self.actions: list[dict[str, Any]] = []
        self.import_questions: list[dict[str, Any]] = []
        self.glyph_number = glyph_number
        self.start_color = start_color
        self.has_shortcut_input = False

    def add(self, identifier: str, params: dict[str, Any] | None = None, custom_output: str | None = None) -> tuple[int, str]:
        uid = new_uuid()
        p = dict(params or {})
        p["UUID"] = uid
        if custom_output:
            p["CustomOutputName"] = custom_output
        idx = len(self.actions)
        self.actions.append({
            "WFWorkflowActionIdentifier": identifier,
            "WFWorkflowActionParameters": p,
        })
        return idx, uid

    def comment(self, text: str) -> None:
        self.actions.append({
            "WFWorkflowActionIdentifier": "is.workflow.actions.comment",
            "WFWorkflowActionParameters": {"WFCommentActionText": text},
        })

    def text(self, parts: str | list[str | dict[str, Any]], custom_output: str | None = None) -> tuple[int, str]:
        val = parts if isinstance(parts, str) else token_string(parts)
        return self.add("is.workflow.actions.gettext", {"WFTextActionText": val}, custom_output)

    def import_text(self, prompt: str, default: str, var_name: str) -> str:
        idx, uid = self.text(default, custom_output=var_name)
        self.import_questions.append({
            "ActionIndex": idx,
            "Category": "Parameter",
            "DefaultValue": default,
            "ParameterKey": "WFTextActionText",
            "Text": prompt,
        })
        self.set_var(var_name, out_ref(uid, var_name))
        return uid

    def set_var(self, name: str, ref: dict[str, Any]) -> str:
        _, uid = self.add(
            "is.workflow.actions.setvariable",
            {
                "WFVariableName": name,
                "WFInput": token_attachment(ref),
            },
        )
        return uid

    def get_file(self, path: str, error_if_not_found: bool = False, custom_output: str | None = None) -> str:
        _, uid = self.add(
            "is.workflow.actions.documentpicker.open",
            {
                "WFShowFilePicker": False,
                "WFGetFilePath": path,
                "WFFileErrorIfNotFound": error_if_not_found,
            },
            custom_output,
        )
        return uid

    def save_file(self, input_ref: dict[str, Any], dest_path: str, overwrite: bool = True) -> str:
        _, uid = self.add(
            "is.workflow.actions.documentpicker.save",
            {
                "WFInput": token_attachment(input_ref),
                "WFAskWhereToSave": False,
                "WFFileDestinationPath": dest_path,
                "WFSaveFileOverwrite": overwrite,
            },
        )
        return uid

    def dictionary(self, items: list[dict[str, Any]], custom_output: str | None = None) -> str:
        _, uid = self.add(
            "is.workflow.actions.dictionary",
            {"WFItems": wf_dict_param(items)},
            custom_output,
        )
        return uid

    def get_dict_value(self, input_ref: dict[str, Any], key: str, custom_output: str | None = None) -> str:
        _, uid = self.add(
            "is.workflow.actions.getvalueforkey",
            {
                "WFInput": token_attachment(input_ref),
                "WFDictionaryKey": key,
            },
            custom_output,
        )
        return uid

    def ask_input(self, prompt: str, default: str | list[str | dict[str, Any]] = "", input_type: str = "Text", custom_output: str | None = None) -> str:
        params: dict[str, Any] = {
            "WFAskActionPrompt": prompt,
            "WFInputType": input_type,
        }
        if default:
            params["WFAskActionDefaultAnswer"] = default if isinstance(default, str) else token_string(default)
        _, uid = self.add("is.workflow.actions.ask", params, custom_output)
        return uid

    def if_start(self, input_ref: dict[str, Any], condition: int, compare_str: str | None = None) -> str:
        gid = new_uuid()
        params: dict[str, Any] = {
            "GroupingIdentifier": gid,
            "WFControlFlowMode": 0,
            "WFCondition": condition,
            "WFInput": {
                "Type": "Variable",
                "Variable": token_attachment(input_ref),
            },
        }
        if compare_str is not None:
            params["WFConditionalActionString"] = compare_str
        self.actions.append({
            "WFWorkflowActionIdentifier": "is.workflow.actions.conditional",
            "WFWorkflowActionParameters": params,
        })
        return gid

    def if_else(self, gid: str) -> None:
        self.actions.append({
            "WFWorkflowActionIdentifier": "is.workflow.actions.conditional",
            "WFWorkflowActionParameters": {
                "GroupingIdentifier": gid,
                "WFControlFlowMode": 1,
            },
        })

    def if_end(self, gid: str) -> None:
        self.actions.append({
            "WFWorkflowActionIdentifier": "is.workflow.actions.conditional",
            "WFWorkflowActionParameters": {
                "GroupingIdentifier": gid,
                "WFControlFlowMode": 2,
            },
        })

    def notify(self, title: str | list[str | dict[str, Any]], body: str | list[str | dict[str, Any]]) -> str:
        t_val = title if isinstance(title, str) else token_string(title)
        b_val = body if isinstance(body, str) else token_string(body)
        _, uid = self.add(
            "is.workflow.actions.notification",
            {
                "WFNotificationActionTitle": t_val,
                "WFNotificationActionBody": b_val,
            },
        )
        return uid

    def post_json(
        self,
        url_parts: list[str | dict[str, Any]],
        headers: list[dict[str, Any]],
        json_items: list[dict[str, Any]],
        custom_output: str | None = None,
    ) -> str:
        _, uid = self.add(
            "is.workflow.actions.downloadurl",
            {
                "WFURL": token_string(url_parts),
                "WFHTTPMethod": "POST",
                "WFHTTPBodyType": "JSON",
                "ShowHeaders": True,
                "WFHTTPHeaders": wf_dict_param(headers),
                "WFJSONValues": wf_dict_param(json_items),
            },
            custom_output,
        )
        return uid

    def post_form(
        self,
        url_parts: list[str | dict[str, Any]],
        headers: list[dict[str, Any]],
        form_items: list[dict[str, Any]],
        custom_output: str | None = None,
    ) -> str:
        _, uid = self.add(
            "is.workflow.actions.downloadurl",
            {
                "WFURL": token_string(url_parts),
                "WFHTTPMethod": "POST",
                "WFHTTPBodyType": "Form",
                "ShowHeaders": True,
                "WFHTTPHeaders": wf_dict_param(headers),
                "WFFormValues": wf_dict_param(form_items),
            },
            custom_output,
        )
        return uid

    def get_url(
        self,
        url_parts: list[str | dict[str, Any]],
        headers: list[dict[str, Any]],
        custom_output: str | None = None,
    ) -> str:
        _, uid = self.add(
            "is.workflow.actions.downloadurl",
            {
                "WFURL": token_string(url_parts),
                "WFHTTPMethod": "GET",
                "ShowHeaders": True,
                "WFHTTPHeaders": wf_dict_param(headers),
            },
            custom_output,
        )
        return uid

    def build_plist_dict(self, workflow_types: list[str] | None = None) -> dict[str, Any]:
        return {
            "WFWorkflowActions": self.actions,
            "WFWorkflowClientVersion": CLIENT_VERSION,
            "WFWorkflowHasOutputFallback": False,
            "WFWorkflowHasShortcutInputVariables": self.has_shortcut_input,
            "WFWorkflowIcon": {
                "WFWorkflowIconGlyphNumber": self.glyph_number,
                "WFWorkflowIconStartColor": self.start_color,
            },
            "WFWorkflowImportQuestions": self.import_questions,
            "WFWorkflowInputContentItemClasses": [
                "WFImageContentItem",
                "WFPDFContentItem",
                "WFStringContentItem",
                "WFGenericFileContentItem",
            ],
            "WFWorkflowMinimumClientVersion": MIN_CLIENT_VERSION,
            "WFWorkflowMinimumClientVersionString": str(MIN_CLIENT_VERSION),
            "WFWorkflowOutputContentItemClasses": [],
            "WFWorkflowTypes": workflow_types if workflow_types is not None else ["NCWidget", "WatchKit"],
            "WFQuickActionSurfaces": [],
        }


# ---------------------------------------------------------------------------
# Shared Helpers: Config Persistence (iCloud Drive/Shortcuts/JotLedger/config.json)
# ---------------------------------------------------------------------------

def _auth_headers() -> list[dict[str, Any]]:
    return [
        dict_text_item("Authorization", ["Bearer ", var_ref("api_token")]),
        dict_text_item("CF-Access-Client-Id", [var_ref("cf_client_id")]),
        dict_text_item("CF-Access-Client-Secret", [var_ref("cf_client_secret")]),
    ]


def _add_config_bootstrap(b: ShortcutBuilder) -> None:
    """Import Questions + iCloud Drive config.json persistence so updates never wipe secrets."""
    b.comment(
        "记个账 JotLedger · iOS 27 配置持久化模块\n"
        "• 首次导入时通过苹果原生导入问题录入域名与密钥（文件本身零机密）。\n"
        "• 自动保存到 iCloud Drive/Shortcuts/JotLedger/config.json，多快捷指令共享且更新不丢失。"
    )
    b.import_text(
        "请输入 JotLedger 服务地址（含协议头，末尾不要加 /）",
        DEFAULT_EXAMPLE_URL,
        "init_base_url",
    )
    b.import_text(
        "请输入 JotLedger API Token（App 设置页 → iOS 快捷指令中生成）",
        "",
        "init_api_token",
    )
    b.import_text(
        "可选：Cloudflare Access Client ID（未开启 Access 直接留空）",
        "",
        "init_cf_client_id",
    )
    b.import_text(
        "可选：Cloudflare Access Client Secret（未开启 Access 直接留空）",
        "",
        "init_cf_client_secret",
    )

    cfg_file_uid = b.get_file("JotLedger/config.json", error_if_not_found=False, custom_output="ConfigFile")
    gid = b.if_start(out_ref(cfg_file_uid, "ConfigFile"), condition=100)  # 100 = has any value
    # Existing config.json found: read values
    u_base = b.get_dict_value(out_ref(cfg_file_uid, "ConfigFile"), "base_url", "base_url")
    b.set_var("base_url", out_ref(u_base, "base_url"))
    u_tok = b.get_dict_value(out_ref(cfg_file_uid, "ConfigFile"), "api_token", "api_token")
    b.set_var("api_token", out_ref(u_tok, "api_token"))
    u_cid = b.get_dict_value(out_ref(cfg_file_uid, "ConfigFile"), "cf_client_id", "cf_client_id")
    b.set_var("cf_client_id", out_ref(u_cid, "cf_client_id"))
    u_csec = b.get_dict_value(out_ref(cfg_file_uid, "ConfigFile"), "cf_client_secret", "cf_client_secret")
    b.set_var("cf_client_secret", out_ref(u_csec, "cf_client_secret"))
    b.if_else(gid)
    # First run: write Import Question values into iCloud Drive/Shortcuts/JotLedger/config.json
    b.set_var("base_url", var_ref("init_base_url"))
    b.set_var("api_token", var_ref("init_api_token"))
    b.set_var("cf_client_id", var_ref("init_cf_client_id"))
    b.set_var("cf_client_secret", var_ref("init_cf_client_secret"))
    dict_uid = b.dictionary(
        [
            dict_text_item("base_url", [var_ref("base_url")]),
            dict_text_item("api_token", [var_ref("api_token")]),
            dict_text_item("cf_client_id", [var_ref("cf_client_id")]),
            dict_text_item("cf_client_secret", [var_ref("cf_client_secret")]),
        ],
        custom_output="InitialConfigDict",
    )
    b.save_file(out_ref(dict_uid, "InitialConfigDict"), "JotLedger/config.json", overwrite=True)
    b.if_end(gid)


def _add_ingest_notification(b: ShortcutBuilder, resp_uid: str, resp_name: str) -> None:
    """Parse /api/ingest JSON response and show a clean iOS notification."""
    err_uid = b.get_dict_value(out_ref(resp_uid, resp_name), "error", "api_error")
    gid = b.if_start(out_ref(err_uid, "api_error"), condition=100)
    b.notify(
        "记个账 · 录入失败",
        [
            out_ref(err_uid, "api_error"),
            "\n若提示 Unauthorized / 401：请在网页设置中吊销旧 Token 并新建，再运行快捷指令的「config」更新连接；不要把 Token 放进网址。",
            "\n暂存文件已保留在 iCloud Drive/Shortcuts/JotLedger/tmp/",
        ],
    )
    b.if_else(gid)
    merchant_uid = b.get_dict_value(out_ref(resp_uid, resp_name), "transaction.merchant", "tx_merchant")
    currency_uid = b.get_dict_value(out_ref(resp_uid, resp_name), "transaction.currency", "tx_currency")
    cents_uid = b.get_dict_value(out_ref(resp_uid, resp_name), "transaction.amount_cents", "tx_cents")
    notices_uid = b.get_dict_value(out_ref(resp_uid, resp_name), "notices", "recording_notices")
    has_transaction = b.if_start(out_ref(cents_uid, "tx_cents"), condition=100)
    # Convert integer cents to decimal amount via Calculate.
    _, amt_uid = b.add(
        "is.workflow.actions.math",
        {"WFInput": token_attachment(out_ref(cents_uid, "tx_cents")), "WFMathOperation": "÷", "WFMathOperand": 100},
        custom_output="tx_amount",
    )
    b.notify("✅ 已记账 · JotLedger", [out_ref(merchant_uid, "tx_merchant"), " · ", out_ref(currency_uid, "tx_currency"), " ", out_ref(amt_uid, "tx_amount"), "\n核对提示：", out_ref(notices_uid, "recording_notices")])
    b.if_else(has_transaction)
    b.notify(
        "记个账 · 服务器未确认",
        "响应中没有账单记录。检查网络、网页登录状态和快捷指令 Token / Cloudflare Access Service Token，再运行 config 更新连接。不要把凭据放入网址。",
    )
    b.if_end(has_transaction)
    b.if_end(gid)


# ---------------------------------------------------------------------------
# Shortcut 1: 记个账 JotLedger (vCard Menu Hub)
# ---------------------------------------------------------------------------

def _build_vcard_menu_text() -> str:
    items = [
        (
            "拍小票记账",
            "拍照或选相册小票 · AI 自动拆税与小费",
            "receipt",
            render_icon_png((16, 185, 129), (5, 150, 105), "camera"),
        ),
        (
            "语音快记",
            "听写一句话 · 自动识别商户、金额与分类",
            "voice",
            render_icon_png((99, 102, 241), (79, 70, 229), "mic"),
        ),
        (
            "文本 / 剪贴板快记",
            "输入自然语言账单 · 支持直接粘贴账单文字",
            "text",
            render_icon_png((245, 158, 11), (217, 119, 6), "text"),
        ),
        (
            "查看 AI 额度与账单",
            "查询当前周期剩余 AI 次数并打开记个账",
            "usage",
            render_icon_png((14, 165, 233), (2, 132, 199), "chart"),
        ),
        (
            "续期 API Token",
            "临近到期（60天内）一键刷新 180 天 Token 并同步 iCloud",
            "renew",
            render_icon_png((20, 184, 166), (13, 148, 136), "refresh"),
        ),
        (
            "更新连接配置",
            "轮换 API Token / Access 密钥并同步 iCloud",
            "config",
            render_icon_png((100, 116, 139), (71, 85, 105), "gear"),
        ),
    ]
    cards: list[str] = []
    for title, subtitle, key, png_bytes in items:
        b64 = base64.b64encode(png_bytes).decode("ascii")
        cards.append(
            "\n".join(
                [
                    "BEGIN:VCARD",
                    "VERSION:3.0",
                    f"N;CHARSET=UTF-8:{title};;;;",
                    f"ORG;CHARSET=UTF-8:{subtitle}",
                    f"NOTE;CHARSET=UTF-8:{key}",
                    f"PHOTO;ENCODING=b;TYPE=PNG:{b64}",
                    "END:VCARD",
                ]
            )
        )
    return "\n".join(cards)


def build_main_hub_shortcut() -> dict[str, Any]:
    # Emerald green tile + receipt/ledger glyph
    b = ShortcutBuilder(glyph_number=59761, start_color=431817727)
    _add_config_bootstrap(b)

    b.comment("vCard Menu 主菜单（带内置高清图标与副标题）")
    _, vcard_uid = b.text(_build_vcard_menu_text(), custom_output="vCardMenuText")
    _, vcf_uid = b.add(
        "is.workflow.actions.setitemname",
        {
            "WFInput": token_attachment(out_ref(vcard_uid, "vCardMenuText")),
            "WFName": "JotLedgerMenu.vcf",
            "WFDontIncludeFileExtension": True,
        },
        custom_output="vCardMenuFile",
    )
    _, contacts_uid = b.add(
        "is.workflow.actions.detect.contacts",
        {"WFInput": token_attachment(out_ref(vcf_uid, "vCardMenuFile"))},
        custom_output="MenuContacts",
    )
    _, chosen_uid = b.add(
        "is.workflow.actions.choosefromlist",
        {
            "WFInput": token_attachment(out_ref(contacts_uid, "MenuContacts")),
            "WFChooseFromListActionPrompt": "记个账 JotLedger · 请选择操作",
            "WFChooseFromListActionSelectMultiple": False,
        },
        custom_output="ChosenContact",
    )
    _, action_key_uid = b.add(
        "is.workflow.actions.properties.contacts",
        {
            "WFInput": token_attachment(out_ref(chosen_uid, "ChosenContact")),
            "WFContentItemPropertyName": "Notes",
        },
        custom_output="ActionKey",
    )
    action_ref = out_ref(action_key_uid, "ActionKey")

    # ---- Branch 1: receipt ----
    gid_receipt = b.if_start(action_ref, condition=4, compare_str="receipt")
    _, photo_uid = b.add(
        "is.workflow.actions.takephoto",
        {"WFCameraCaptureShowPreview": True},
        custom_output="ReceiptPhoto",
    )
    # Stage receipt in iCloud Drive/Shortcuts/JotLedger/tmp/last_receipt.jpg
    b.save_file(out_ref(photo_uid, "ReceiptPhoto"), "JotLedger/tmp/last_receipt.jpg", overwrite=True)
    resp_r = b.post_form(
        [var_ref("base_url"), "/api/ingest"],
        _auth_headers(),
        [
            dict_file_item("image", out_ref(photo_uid, "ReceiptPhoto")),
            dict_text_item("source", "shortcut_receipt"),
            dict_text_item("idempotency_key", ["receipt-", current_date_ref()]),
        ],
        custom_output="ReceiptResp",
    )
    _add_ingest_notification(b, resp_r, "ReceiptResp")
    b.if_end(gid_receipt)

    # ---- Branch 2: voice ----
    gid_voice = b.if_start(action_ref, condition=4, compare_str="voice")
    _, dictated_uid = b.add(
        "is.workflow.actions.dictatetext",
        {"WFSpeechLanguage": "zh-CN"},
        custom_output="VoiceText",
    )
    b.save_file(out_ref(dictated_uid, "VoiceText"), "JotLedger/tmp/last_voice.txt", overwrite=True)
    resp_v = b.post_json(
        [var_ref("base_url"), "/api/ingest"],
        _auth_headers(),
        [
            dict_text_item("text", [out_ref(dictated_uid, "VoiceText")]),
            dict_text_item("source", "shortcut_voice"),
            dict_text_item("idempotency_key", ["voice-", current_date_ref()]),
        ],
        custom_output="VoiceResp",
    )
    _add_ingest_notification(b, resp_v, "VoiceResp")
    b.if_end(gid_voice)

    # ---- Branch 3: text ----
    gid_text = b.if_start(action_ref, condition=4, compare_str="text")
    note_uid = b.ask_input("请输入账单内容（例：Costco 买了 86.5 加元日用品）", custom_output="NoteText")
    b.save_file(out_ref(note_uid, "NoteText"), "JotLedger/tmp/last_text.txt", overwrite=True)
    resp_t = b.post_json(
        [var_ref("base_url"), "/api/ingest"],
        _auth_headers(),
        [
            dict_text_item("text", [out_ref(note_uid, "NoteText")]),
            dict_text_item("source", "shortcut_text"),
            dict_text_item("idempotency_key", ["text-", current_date_ref()]),
        ],
        custom_output="TextResp",
    )
    _add_ingest_notification(b, resp_t, "TextResp")
    b.if_end(gid_text)

    # ---- Branch 4: usage ----
    gid_usage = b.if_start(action_ref, condition=4, compare_str="usage")
    usage_uid = b.get_url(
        [var_ref("base_url"), "/api/ai/usage"],
        _auth_headers(),
        custom_output="UsageResp",
    )
    used_uid = b.get_dict_value(out_ref(usage_uid, "UsageResp"), "used", "ai_used")
    limit_uid = b.get_dict_value(out_ref(usage_uid, "UsageResp"), "limit", "ai_limit")
    b.notify(
        "📊 记个账 AI 用量",
        ["当前周期已用 ", out_ref(used_uid, "ai_used"), " / ", out_ref(limit_uid, "ai_limit"), " 次"],
    )
    b.add("is.workflow.actions.openurl", {"WFInput": token_string([var_ref("base_url")])})
    b.if_end(gid_usage)

    # ---- Branch 5: renew ----
    gid_renew = b.if_start(action_ref, condition=4, compare_str="renew")
    renew_resp_uid = b.post_json(
        [var_ref("base_url"), "/api/tokens/renew"],
        _auth_headers(),
        [],
        custom_output="RenewResp",
    )
    new_tok_uid = b.get_dict_value(out_ref(renew_resp_uid, "RenewResp"), "token", "RenewedToken")
    gid_renew_ok = b.if_start(out_ref(new_tok_uid, "RenewedToken"), condition=100)
    new_exp_uid = b.get_dict_value(out_ref(renew_resp_uid, "RenewResp"), "expires_at", "RenewedExpiresAt")
    b.set_var("api_token", out_ref(new_tok_uid, "RenewedToken"))
    renewed_dict = b.dictionary(
        [
            dict_text_item("base_url", [var_ref("base_url")]),
            dict_text_item("api_token", [out_ref(new_tok_uid, "RenewedToken")]),
            dict_text_item("cf_client_id", [var_ref("cf_client_id")]),
            dict_text_item("cf_client_secret", [var_ref("cf_client_secret")]),
        ],
        custom_output="RenewedConfigDict",
    )
    b.save_file(out_ref(renewed_dict, "RenewedConfigDict"), "JotLedger/config.json", overwrite=True)
    b.notify(
        "✅ API Token 已续期",
        [
            "新 180 天 Token 已同步至 iCloud Drive/Shortcuts/JotLedger/config.json\n新到期时间：",
            out_ref(new_exp_uid, "RenewedExpiresAt"),
        ],
    )
    b.if_else(gid_renew_ok)
    renew_days_uid = b.get_dict_value(out_ref(renew_resp_uid, "RenewResp"), "days_remaining", "RenewDaysLeft")
    renew_err_uid = b.get_dict_value(out_ref(renew_resp_uid, "RenewResp"), "error", "RenewError")
    gid_has_days = b.if_start(out_ref(renew_days_uid, "RenewDaysLeft"), condition=100)
    b.notify(
        "ℹ️ 暂无需续期 · JotLedger",
        [
            "当前 Token 距离到期还有 ",
            out_ref(renew_days_uid, "RenewDaysLeft"),
            " 天（剩余 60 天内可一键续期）。",
        ],
    )
    b.if_else(gid_has_days)
    b.notify(
        "记个账 · Token 续期失败",
        [
            out_ref(renew_err_uid, "RenewError"),
            "\n若 Token 已过期或失效，请在网页设置页轮换或新建 Token，再运行「更新连接配置」。",
        ],
    )
    b.if_end(gid_has_days)
    b.if_end(gid_renew_ok)
    b.if_end(gid_renew)

    # ---- Branch 6: config ----
    gid_cfg = b.if_start(action_ref, condition=4, compare_str="config")
    new_base = b.ask_input("更新 JotLedger 服务地址", default=[var_ref("base_url")], custom_output="NewBaseUrl")
    new_tok = b.ask_input("更新 JotLedger API Token", default=[var_ref("api_token")], custom_output="NewApiToken")
    new_cid = b.ask_input("更新 Cloudflare Access Client ID（可选）", default=[var_ref("cf_client_id")], custom_output="NewCfId")
    new_csec = b.ask_input("更新 Cloudflare Access Client Secret（可选）", default=[var_ref("cf_client_secret")], custom_output="NewCfSecret")
    new_dict = b.dictionary(
        [
            dict_text_item("base_url", [out_ref(new_base, "NewBaseUrl")]),
            dict_text_item("api_token", [out_ref(new_tok, "NewApiToken")]),
            dict_text_item("cf_client_id", [out_ref(new_cid, "NewCfId")]),
            dict_text_item("cf_client_secret", [out_ref(new_csec, "NewCfSecret")]),
        ],
        custom_output="UpdatedConfigDict",
    )
    b.save_file(out_ref(new_dict, "UpdatedConfigDict"), "JotLedger/config.json", overwrite=True)
    b.notify("⚙️ 配置已更新", "已保存到 iCloud Drive/Shortcuts/JotLedger/config.json")
    b.if_end(gid_cfg)

    return b.build_plist_dict(workflow_types=["NCWidget", "WatchKit", "ActionExtension"])


# ---------------------------------------------------------------------------
# Shortcut 2: 记个账 Apple Pay 自动记账 (Zero-UI Background Automation)
# ---------------------------------------------------------------------------

def build_apple_pay_shortcut() -> dict[str, Any]:
    # Deep indigo tile + credit card glyph
    b = ShortcutBuilder(glyph_number=59718, start_color=946986751)
    b.has_shortcut_input = True
    _add_config_bootstrap(b)

    b.comment(
        "Apple Pay 钱包交易静默自动化\n"
        "用法：快捷指令 App → 自动化 → 个人自动化 → 交易 → 选择银行卡 → 立即运行 → 运行本快捷指令（传入「快捷指令输入」）。"
    )
    _, merchant_uid = b.text([ext_input_ref("Merchant")], custom_output="WalletMerchant")
    _, amount_uid = b.text([ext_input_ref("Amount")], custom_output="WalletAmount")
    _, card_uid = b.text([ext_input_ref("Card or Pass")], custom_output="WalletCard")
    _, idem_uid = b.text(
        [
            "apple_pay-",
            current_date_ref(),
            "-",
            out_ref(merchant_uid, "WalletMerchant"),
            "-",
            out_ref(amount_uid, "WalletAmount"),
        ],
        custom_output="IdemKey",
    )

    # Stage last Apple Pay payload for troubleshooting / offline audit
    stage_dict = b.dictionary(
        [
            dict_text_item("merchant", [out_ref(merchant_uid, "WalletMerchant")]),
            dict_text_item("amount", [out_ref(amount_uid, "WalletAmount")]),
            dict_text_item("card", [out_ref(card_uid, "WalletCard")]),
            dict_text_item("occurred_at", [current_date_ref()]),
            dict_text_item("idempotency_key", [out_ref(idem_uid, "IdemKey")]),
        ],
        custom_output="ApplePayStage",
    )
    b.save_file(out_ref(stage_dict, "ApplePayStage"), "JotLedger/tmp/last_apple_pay.json", overwrite=True)

    resp_uid = b.post_json(
        [var_ref("base_url"), "/api/ingest"],
        _auth_headers(),
        [
            dict_text_item("merchant", [out_ref(merchant_uid, "WalletMerchant")]),
            dict_text_item("amount", [out_ref(amount_uid, "WalletAmount")]),
            dict_text_item("card", [out_ref(card_uid, "WalletCard")]),
            dict_text_item("source", "apple_pay"),
            dict_text_item("occurred_at", [current_date_ref()]),
            dict_text_item("idempotency_key", [out_ref(idem_uid, "IdemKey")]),
        ],
        custom_output="ApplePayResp",
    )
    _add_ingest_notification(b, resp_uid, "ApplePayResp")
    return b.build_plist_dict(workflow_types=[])


# ---------------------------------------------------------------------------
# Validator & Signer
# ---------------------------------------------------------------------------

def validate_shortcut(name: str, data: dict[str, Any]) -> None:
    actions = data.get("WFWorkflowActions", [])
    if not actions:
        raise ValueError(f"{name}: WFWorkflowActions is empty")

    # 1. Verify Import Questions point to valid gettext actions
    for q in data.get("WFWorkflowImportQuestions", []):
        idx = q["ActionIndex"]
        if idx < 0 or idx >= len(actions):
            raise ValueError(f"{name}: ImportQuestion ActionIndex {idx} out of range")
        if actions[idx]["WFWorkflowActionIdentifier"] != "is.workflow.actions.gettext":
            raise ValueError(f"{name}: ImportQuestion ActionIndex {idx} is not gettext")

    # 2. Verify control flow grouping pairs
    open_groups: list[str] = []
    for a in actions:
        p = a.get("WFWorkflowActionParameters", {})
        if "WFControlFlowMode" in p:
            mode = p["WFControlFlowMode"]
            gid = p["GroupingIdentifier"]
            if mode == 0:
                open_groups.append(gid)
            elif mode == 1:
                if not open_groups or open_groups[-1] != gid:
                    raise ValueError(f"{name}: mismatched else for group {gid}")
            elif mode == 2:
                if not open_groups or open_groups[-1] != gid:
                    raise ValueError(f"{name}: mismatched end for group {gid}")
                open_groups.pop()
    if open_groups:
        raise ValueError(f"{name}: unclosed control flow groups: {open_groups}")

    # 3. Verify all WFTextTokenString attachmentsByRange offsets match U+FFFC
    def check_obj(obj: Any) -> None:
        if isinstance(obj, dict):
            if obj.get("WFSerializationType") == "WFTextTokenString":
                val = obj.get("Value", {})
                s = val.get("string", "")
                for rng in val.get("attachmentsByRange", {}):
                    m = re.fullmatch(r"\{(\d+),\s*1\}", rng)
                    if not m:
                        raise ValueError(f"{name}: invalid range key {rng}")
                    pos = int(m.group(1))
                    if pos < 0 or pos >= len(s) or s[pos] != OBJ_REPLACEMENT:
                        raise ValueError(f"{name}: attachment range {rng} does not point to U+FFFC in {s!r}")
            for v in obj.values():
                check_obj(v)
        elif isinstance(obj, list):
            for item in obj:
                check_obj(item)

    check_obj(actions)

    # 4. Zero-secret sanity scan (generic secret patterns only)
    xml_text = plistlib.dumps(data, fmt=plistlib.FMT_XML).decode("utf-8")
    for pattern in (r"AIzaSy[0-9A-Za-z_-]{20,}", r"[0-9a-f]{32}\.access", r"-----BEGIN [A-Z ]*PRIVATE KEY-----"):
        if re.search(pattern, xml_text):
            raise ValueError(f"{name}: forbidden secret pattern detected: {pattern}")


def sign_remote_server(name: str, xml_bytes: bytes, url: str, api_key: str = "") -> bytes:
    """Sign via a compatible shortcut-signing-server or RoutineHub HubSign endpoint."""
    payload = json.dumps(
        {
            "shortcutName": name,
            "shortcut": xml_bytes.decode("utf-8"),
        }
    ).encode("utf-8")
    headers = {
        "Content-Type": "application/json",
        "Origin": HUBSIGN_ORIGIN,
        "User-Agent": "JotLedger-Shortcut-Builder/1.0",
    }
    if api_key:
        headers["Authorization"] = f"Bearer {api_key}"
        headers["X-API-Key"] = api_key

    req = urllib.request.Request(url, data=payload, method="POST", headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=45) as resp:
            signed = resp.read()
            final_url = resp.geturl()
    except urllib.error.HTTPError as e:
        raise RuntimeError(
            f"Remote signing server returned HTTP {e.code} ({url}). "
        "Use --sign local on your iCloud-signed-in Mac or --sign none."
        ) from e

    if not signed.startswith(b"AEA1"):
        snippet = signed[:80].decode("utf-8", errors="replace").replace("\n", " ").strip()
        raise RuntimeError(
            f"Remote signing server ({final_url}) did not return an Apple AEA1 container "
            f"(got: {snippet!r}). Note: RoutineHub retired unauthenticated hubsign.routinehub.services "
            "and now redirects (302) to routinehub.co; use --sign local on macOS or configure a valid custom "
            "SIGNING_SERVER_URL / ROUTINEHUB_API_KEY."
        )
    return signed


def sign_local_macos(unsigned_path: Path, signed_path: Path) -> bytes:
    # Ensure Apple binary1 plist format via plutil if available on macOS
    subprocess.run(
        ["plutil", "-convert", "binary1", str(unsigned_path)],
        capture_output=True,
        check=False,
    )
    proc = subprocess.run(
        [
            "shortcuts",
            "sign",
            "--mode",
            "anyone",
            "--input",
            str(unsigned_path),
            "--output",
            str(signed_path),
        ],
        capture_output=True,
        text=True,
        check=False,
    )
    if proc.returncode != 0:
        raise RuntimeError(f"macOS shortcuts sign failed: {proc.stderr.strip() or proc.stdout.strip()}")
    data = signed_path.read_bytes()
    if not data.startswith(b"AEA1"):
        raise RuntimeError("macOS shortcuts sign did not output AEA1 container")
    return data


def _write_mac_sign_helper(out_dir: Path, names: list[str]) -> None:
    lines = [
        "#!/usr/bin/env bash",
        "# Run on your iCloud-signed-in Mac to Apple-sign the unsigned .shortcut files for iPhone import.",
        "set -euo pipefail",
        'DIR="$(cd "$(dirname "$0")" && pwd)"',
        'mkdir -p "$DIR/signed"',
    ]
    for name in names:
        lines.append(
            f'shortcuts sign --mode anyone --input "$DIR/{name}.shortcut" --output "$DIR/signed/{name}.shortcut"'
        )
    lines.append('echo "Done! Signed shortcuts are in: $DIR/signed/"')
    helper = out_dir / "sign_on_mac.sh"
    helper.write_text("\n".join(lines) + "\n", encoding="utf-8")
    helper.chmod(0o755)


def main() -> int:
    import os

    parser = argparse.ArgumentParser(description="Build & sign JotLedger iOS 27 Shortcuts")
    parser.add_argument("--out", default="dist/shortcuts", help="Output directory")
    parser.add_argument(
        "--sign",
        choices=("none", "local", "remote"),
        default="none",
        help="Signing mode: none (unsigned bplist + sign_on_mac.sh), local (macOS iCloud), or remote (custom API)",
    )
    parser.add_argument(
        "--signing-url",
        default=os.environ.get("SIGNING_SERVER_URL", ""),
        help="Custom remote signing server URL (required for --sign remote)",
    )
    parser.add_argument(
        "--api-key",
        default=os.environ.get("ROUTINEHUB_API_KEY", ""),
        help="Optional API key for remote signing server",
    )
    args = parser.parse_args()
    if args.sign == "remote" and not args.signing_url:
        parser.error("--sign remote requires --signing-url or SIGNING_SERVER_URL")

    out_dir = Path(args.out)
    out_dir.mkdir(parents=True, exist_ok=True)

    specs = [
        ("记个账 JotLedger", build_main_hub_shortcut()),
        ("记个账 Apple Pay 自动记账", build_apple_pay_shortcut()),
    ]

    checksums: list[str] = []
    for name, plist_dict in specs:
        validate_shortcut(name, plist_dict)
        xml_bytes = plistlib.dumps(plist_dict, fmt=plistlib.FMT_XML)
        bplist_bytes = plistlib.dumps(plist_dict, fmt=plistlib.FMT_BINARY)

        target_path = out_dir / f"{name}.shortcut"
        if args.sign == "none":
            target_path.write_bytes(bplist_bytes)
            status = "unsigned (bplist00)"
        elif args.sign == "remote":
            signed = sign_remote_server(name, xml_bytes, args.signing_url, args.api_key)
            target_path.write_bytes(signed)
            status = "signed via remote server (AEA1)"
        else:  # local
            tmp_unsigned = out_dir / f".{name}.unsigned.shortcut"
            tmp_unsigned.write_bytes(bplist_bytes)
            try:
                sign_local_macos(tmp_unsigned, target_path)
            finally:
                tmp_unsigned.unlink(missing_ok=True)
            status = "signed via macOS shortcuts sign (AEA1)"

        digest = hashlib.sha256(target_path.read_bytes()).hexdigest()
        checksums.append(f"{digest}  {target_path.name}")
        print(f"[ok] {target_path.name} ({target_path.stat().st_size} bytes) — {status}")

    if args.sign == "none":
        _write_mac_sign_helper(out_dir, [name for name, _ in specs])

    (out_dir / "SHA256SUMS.txt").write_text("\n".join(checksums) + "\n", encoding="utf-8")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
