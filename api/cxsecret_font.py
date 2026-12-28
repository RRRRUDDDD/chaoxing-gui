##
# @Author: SocialSisterYi
# @Edit: Samueli924
# @Reference: https://github.com/SocialSisterYi/xuexiaoyi-to-xuexitong-tampermonkey-proxy
#

import base64
import hashlib
import json
import os
import sys
import threading
from io import BytesIO
from pathlib import Path
from typing import Dict, IO, Optional, Union

from fontTools.ttLib.tables._g_l_y_f import Glyph, table__g_l_y_f
from fontTools.ttLib.ttFont import TTFont

from api.exceptions import FontDecodeError
from api.logger import logger

# 康熙部首替换表
KX_RADICALS_TAB = str.maketrans(
    # 康熙部首
    "⼀⼁⼂⼃⼄⼅⼆⼇⼈⼉⼊⼋⼌⼍⼎⼏⼐⼑⼒⼓⼔⼕⼖⼗⼘⼙⼚⼛⼜⼝⼞⼟⼠⼡⼢⼣⼤⼥⼦⼧⼨⼩⼪⼫⼬⼭⼮⼯⼰⼱⼲⼳⼴⼵⼶⼷⼸⼹⼺⼻⼼⼽⼾⼿⽀⽁⽂⽃⽄⽅⽆⽇⽈⽉⽊⽋⽌⽍⽎⽏⽐⽑⽒⽓⽔⽕⽖⽗⽘⽙⽚⽛⽜⽝⽞⽟⽠⽡⽢⽣⽤⽥⽦⽧⽨⽩⽪⽫⽬⽭⽮⽯⽰⽱⽲⽳⽴⽵⽶⽷⽸⽹⽺⽻⽼⽽⽾⽿⾀⾁⾂⾃⾄⾅⾆⾇⾈⾉⾊⾋⾌⾍⾎⾏⾐⾑⾒⾓⾔⾕⾖⾗⾘⾙⾚⾛⾜⾝⾞⾟⾠⾡⾢⾣⾤⾥⾦⾧⾨⾩⾪⾫⾬⾭⾮⾯⾰⾱⾲⾳⾴⾵⾶⾷⾸⾹⾺⾻⾼髙⾽⾾⾿⿀⿁⿂⿃⿄⿅⿆⿇⿈⿉⿊⿋⿌⿍⿎⿏⿐⿑⿒⿓⿔⿕⺠⻬⻩⻢⻜⻅⺟⻓",
    # 对应汉字
    "一丨丶丿乙亅二亠人儿入八冂冖冫几凵刀力勹匕匚匸十卜卩厂厶又口囗土士夂夊夕大女子宀寸小尢尸屮山巛工己巾干幺广廴廾弋弓彐彡彳心戈戶手支攴文斗斤方无日曰月木欠止歹殳毋比毛氏气水火爪父爻爿片牙牛犬玄玉瓜瓦甘生用田疋疒癶白皮皿目矛矢石示禸禾穴立竹米糸缶网羊羽老而耒耳聿肉臣自至臼舌舛舟艮色艸虍虫血行衣襾見角言谷豆豕豸貝赤走足身車辛辰辵邑酉采里金長門阜隶隹雨青非面革韋韭音頁風飛食首香馬骨高高髟鬥鬯鬲鬼魚鳥鹵鹿麥麻黃黍黑黹黽鼎鼓鼠鼻齊齒龍龜龠民齐黄马飞见母长",
)


def resource_path(relative_path: str) -> str:
    """Resolve a bundled resource independently of the working directory.

    The Tauri host runs the backend with the data directory as cwd, and the
    CLI may be started anywhere, so never resolve against ``"."``.
    """
    base_path = getattr(sys, "_MEIPASS", None) or Path(__file__).resolve().parent.parent
    return os.path.join(base_path, relative_path)


class FontHashDAO:
    """
    字体哈希数据访问对象，负责管理字体哈希映射表
    """

    def __init__(self, file_path: str = "resource/font_map_table.json"):
        """
        初始化字体哈希数据访问对象

        Args:
            file_path: 字体映射表JSON文件路径，相对于资源目录
        
        Raises:
            FileNotFoundError: 当字体映射表文件不存在时
            json.JSONDecodeError: 当字体映射表JSON格式错误时
        """
        self.char_map: Dict[str, str] = {}  # unicode -> hash
        self.hash_map: Dict[str, str] = {}  # hash -> unicode
        
        full_path = resource_path(file_path)
        try:
            with open(full_path, "r", encoding="utf-8") as fp:
                self.char_map = json.load(fp)
                if (not isinstance(self.char_map, dict) or not self.char_map
                        or any(not isinstance(value, str) for value in self.char_map.values())):
                    raise ValueError("字体映射表内容无效")
                self.hash_map = {hash_val: char for char, hash_val in self.char_map.items()}
        except (OSError, ValueError) as e:
            raise FontDecodeError(f"加载字体映射表失败: {full_path} - {e}") from e

    def find_char(self, font_hash: str) -> Optional[str]:
        """
        通过字体哈希值查找对应的Unicode字符编码

        Args:
            font_hash: 字体哈希值

        Returns:
            对应的Unicode字符编码，如果未找到则返回None
        """
        return self.hash_map.get(font_hash)

    def find_hash(self, char: str) -> Optional[str]:
        """
        通过Unicode字符编码查找对应的字体哈希值

        Args:
            char: Unicode字符编码 (如 "uni4E00")

        Returns:
            对应的字体哈希值，如果未找到则返回None
        """
        return self.char_map.get(char)


# The 1.6 MB table is only needed for encrypted questions, so it is read on
# first use. A failure is cached too: the packaged file will not appear later.
_dao: Optional[FontHashDAO] = None
_dao_error: Optional[str] = None
_dao_lock = threading.Lock()


def font_hash_dao() -> FontHashDAO:
    """Load the font hash table once; raise FontDecodeError when it is missing."""
    global _dao, _dao_error
    with _dao_lock:
        if _dao is None and _dao_error is None:
            try:
                _dao = FontHashDAO()
            except FontDecodeError as exc:
                _dao_error = str(exc)
                logger.error("字体映射表缺失，加密字体题目无法解码: {}", exc)
        if _dao is None:
            raise FontDecodeError(f"字体映射表缺失，加密字体题目无法解码: {_dao_error}")
        return _dao


def hash_glyph(glyph: Glyph) -> str:
    """
    计算TTF字体字形的哈希值
    
    Args:
        glyph: TTF字体字形对象
    
    Returns:
        字形的MD5哈希值
    """
    if glyph.numberOfContours <= 0:
        return ""
    
    pos_data = []
    last_index = 0
    
    for i in range(glyph.numberOfContours):
        end_point = glyph.endPtsOfContours[i]
        for j in range(last_index, end_point + 1):
            x, y = glyph.coordinates[j]
            flag = glyph.flags[j] & 0x01
            pos_data.append(f"{x}{y}{flag}")
        last_index = end_point + 1
    
    pos_bin = "".join(pos_data)
    return hashlib.md5(pos_bin.encode()).hexdigest()


def translate_kx(text: str) -> str:
    """将康熙部首/兼容部首字符归一化为标准汉字。"""
    return str(text or "").translate(KX_RADICALS_TAB)


def _is_cjk(ch: str) -> bool:
    return "\u4e00" <= ch <= "\u9fff"


def _parse_uni_codepoint(name: str) -> Optional[int]:
    if not isinstance(name, str) or not name.startswith("uni") or len(name) <= 3:
        return None
    try:
        cp = int(name[3:], 16)
    except ValueError:
        return None
    return cp if 0 <= cp <= 0x10FFFF else None


def count_undecoded_cjk(
    dst_fontmap: Dict[str, str],
    dao: Optional["FontHashDAO"] = None,
) -> tuple[int, int]:
    """统计字体映射中 CJK 字符总数与未命中映射表的数量。"""
    resolved_dao = dao if dao is not None else font_hash_dao()
    total = 0
    unknown = 0
    for name, glyph_hash in dst_fontmap.items():
        cp = _parse_uni_codepoint(name)
        if cp is None or not _is_cjk(chr(cp)):
            continue
        total += 1
        if not resolved_dao.find_char(glyph_hash):
            unknown += 1
    return total, unknown


def report_font_map_diagnostics(
    dst_fontmap: Dict[str, str],
    dao: Optional["FontHashDAO"] = None,
) -> tuple[int, int]:
    """每页输出一次字体解密诊断日志：仅在映射为空或存在未还原 CJK 字形时告警。"""
    try:
        total, unknown = count_undecoded_cjk(dst_fontmap, dao=dao)
    except FontDecodeError:
        return 0, 0
    if total == 0:
        logger.warning("题目字体解密：加密字体里没有可用的字形映射，题目可能显示乱码")
    elif unknown > 0:
        logger.warning(
            "题目字体解密：加密字体有 {} 个字，{} 个没能还原，题目可能显示乱码",
            total,
            unknown,
        )
    else:
        logger.debug("题目字体解密：加密字体有 {} 个字，全部还原", total)
    return total, unknown


def font2map(font_data: Union[IO, Path, str]) -> Dict[str, str]:
    """
    从字体文件或Base64编码的字体数据中提取字形哈希映射表

    同时读取 Unicode ``cmap`` 子表与 ``uniXXXX`` 字形名，兼容 ``post`` 表格式 3
    （无字形名称）的加密字体。

    Args:
        font_data: 字体文件路径、文件对象或Base64编码的字体数据

    Returns:
        字形名称到哈希值的映射字典 ({"uni4E00": "hash值", ...})

    Raises:
        FontDecodeError: 当无法解析字体数据时
    """
    font_hashmap: Dict[str, str] = {}

    # 处理Base64编码的字体数据
    if isinstance(font_data, str) and font_data.startswith("data:application/font-ttf;charset=utf-8;base64,"):
        try:
            font_data = BytesIO(base64.b64decode(font_data[47:]))
        except Exception as e:
            raise FontDecodeError(f"无法解码Base64字体数据: {e}") from e

    try:
        with TTFont(font_data, lazy=False) as font_file:
            table: table__g_l_y_f = font_file["glyf"]
            # 1. 优先通过 Unicode cmap 子表建立 码点 -> 字形哈希 映射（兼容 post format 3 无名宇形）
            if "cmap" in font_file:
                for subtable in font_file["cmap"].tables:
                    if not subtable.isUnicode():
                        continue
                    for cp, glyph_name in subtable.cmap.items():
                        char_code = f"uni{cp:X}"
                        if char_code in font_hashmap:
                            continue
                        glyph = table.glyphs.get(glyph_name)
                        if glyph is None:
                            continue
                        glyph_hash = hash_glyph(glyph)
                        if glyph_hash:
                            font_hashmap[char_code] = glyph_hash

            # 2. 兼容旧版依赖 uniXXXX 字形名的字体（仅补齐 cmap 未覆盖的条目）
            for name in table.glyphOrder:
                if not name.startswith("uni"):
                    continue
                cp = _parse_uni_codepoint(name)
                canonical_key = f"uni{cp:X}" if cp is not None else name
                if canonical_key in font_hashmap:
                    continue
                glyph = table.glyphs.get(name)
                if glyph is None:
                    continue
                glyph_hash = hash_glyph(glyph)
                if glyph_hash:
                    font_hashmap[canonical_key] = glyph_hash
    except Exception as e:
        raise FontDecodeError(f"无法解析字体文件: {e}") from e

    report_font_map_diagnostics(font_hashmap)
    return font_hashmap


def decrypt(dst_fontmap: Dict[str, str], encrypted_text: str) -> str:
    """
    解密超星学习通加密字体的文本
    
    Args:
        dst_fontmap: 目标字体的字形哈希映射表
        encrypted_text: 加密的文本
    
    Returns:
        解密后的文本

    Raises:
        FontDecodeError: 字体映射表缺失时
    """
    dao = font_hash_dao()
    result = []

    for char in encrypted_text:
        # 构造Unicode字符名称 (如 "uni4E00")
        char_code = f"uni{ord(char):X}"
        
        # 查找字符在目标字体中的哈希值
        if char_code in dst_fontmap:
            dst_hash = dst_fontmap[char_code]
            # 通过哈希值找回原始字符
            original_char_code = dao.find_char(dst_hash)
            if original_char_code:
                # 将Unicode编码转换为字符
                try:
                    original_char = chr(int(original_char_code[3:], 16))
                    result.append(original_char)
                    continue
                except (ValueError, IndexError):
                    pass
        
        # 如果无法解密，则保留原字符
        result.append(char)
    
    # 替换解密后的康熙部首
    return translate_kx("".join(result))
