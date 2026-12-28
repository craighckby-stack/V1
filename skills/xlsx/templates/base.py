"""
xlsx skill — Base Template
===========================
Single source of truth for design tokens, font resolution, and style factories.
All scene/engine code MUST import from here. Never hardcode colors, fonts, or styles.

Usage:
    from templates.base import *

    # To switch palette based on user prompt (call BEFORE creating styles):
    use_palette("帮我做一个温暖的销售月报")  # Chinese prompt example
    # → All color tokens and style factories now use 'warm' palette.

    # Or manually:
    use_palette_explicit("warm")
"""

import platform
from openpyxl.styles import PatternFill, Font, Border, Side, Alignment
from copy import copy
from typing import Dict, List, Optional, Union


# ============================================================
# §1  Font Resolution (cross-platform fallback chain)
# ============================================================

class FontResolver:
    """Handles font resolution with platform-specific fallback chains."""
    
    def __init__(self):
        self._platform_hints = {
            "Darwin":  {"PingFang SC", "Hiragino Sans GB", ".AppleSystemUIFont"},
            "Windows": {"Microsoft YaHei", "SimHei", "SimSun"},
            "Linux":   {"Noto Sans CJK SC", "WenQuanYi Micro Hei", "Source Han Sans SC"},
        }
        self._heavy_fonts = {
            "SimHei", "Microsoft YaHei", "PingFang SC",
            "Noto Sans CJK SC", "Source Han Sans SC",
            "Hiragino Sans GB", "WenQuanYi Micro Hei",
        }
        self._initialize_fonts()
    
    def _initialize_fonts(self):
        """Initialize font constants based on platform."""
        self.cjk_chain = [
            "PingFang SC",         # macOS
            "Microsoft YaHei",     # Windows
            "Noto Sans CJK SC",    # Linux / Android
            "Hiragino Sans GB",    # macOS alt
            "Source Han Sans SC",  # Adobe cross-platform
            "SimHei",              # classic fallback
        ]
        
        self.latin_chain = [
            "Times New Roman",
            "Georgia",
            "serif",
        ]
        
        self.font_cjk = self._resolve_font(self.cjk_chain)
        self.font_latin = self._resolve_font(self.latin_chain)
        self.font_name = self.font_cjk  # Primary font — CJK font covers ASCII too
        self.header_bold = self.font_name not in self._heavy_fonts
    
    def _resolve_font(self, candidates: List[str]) -> str:
        """Return the first font name likely available on this OS."""
        system = platform.system()
        available = self._platform_hints.get(system, set())
        for name in candidates:
            if name in available:
                return name
        return candidates[0]
    
    def get_font_title(self) -> Font:
        """16pt title font — left-aligned, no fill."""
        return Font(name=self.font_name, size=16, bold=self.header_bold, color=PRIMARY)
    
    def get_font_header(self) -> Font:
        """11pt header font — text color on primary background."""
        return Font(name=self.font_name, size=11, bold=self.header_bold, color=HEADER_TEXT)
    
    def get_font_subheader(self) -> Font:
        """11pt sub-header — primary color text."""
        return Font(name=self.font_name, size=11, bold=self.header_bold, color=PRIMARY)
    
    def get_font_body(self) -> Font:
        """11pt body text."""
        return Font(name=self.font_name, size=11, color=NEUTRAL_900)
    
    def get_font_caption(self) -> Font:
        """9pt caption / footnote."""
        return Font(name=self.font_name, size=9, color=NEUTRAL_600)
    
    def get_font_kpi(self) -> Font:
        """22pt big KPI number."""
        return Font(name=self.font_name, size=22, bold=self.header_bold, color=PRIMARY)
    
    def get_font_kpi_label(self) -> Font:
        """9pt KPI label."""
        return Font(name=self.font_name, size=9, color=NEUTRAL_600)
    
    def make_chart_title(self, text: str, size_pt: int = 12, bold: bool = True, 
                        axis: bool = False, max_line_chars: int = 6):
        """
        Build a chart Title with font baked into <tx><rich><defRPr>/<rPr>.
        Ensures WPS and Office render identical font name and size.
        Uses FONT_NAME and HEADER_BOLD from §1 — no hardcoded font names.

        Args:
            axis: If True, set bodyPr rot=-5400000 (rotate -90°) for Y-axis titles.
            max_line_chars: For axis titles, auto-insert line breaks (\n) when text
                  exceeds this length. Breaks at parentheses boundaries.
                  The text stays in ONE run inside ONE paragraph — this prevents
                  WPS/Office from creating separate overlapping text boxes.
                  Set to 0 or None to disable.

        Key insight: Multiple <p> paragraphs in axis titles cause WPS to render
        them as stacked overlapping text boxes. Instead, we use a SINGLE <r> run
        with \\n line breaks inside the text, which both Office and WPS render
        as line breaks within the same text box.
        """
        from openpyxl.chart.title import Title
        from openpyxl.chart.text import Text, RichText
        from openpyxl.drawing.text import (
            Paragraph, ParagraphProperties, CharacterProperties,
            Font as DrawingFont, RichTextProperties, RegularTextRun,
            LineBreak,
        )
        from copy import deepcopy
        import re

        rpr = CharacterProperties(
            latin=DrawingFont(typeface=self.font_name),
            ea=DrawingFont(typeface=self.font_name),
            sz=int(size_pt * 100),
            b=bold if self.header_bold else False,
        )

        def _insert_breaks(text, max_chars):
            """Insert \\n before parentheses when text exceeds max_chars."""
            if not max_chars or len(text) <= max_chars:
                return text
            # Insert \n before '(' or '（'
            result = re.sub(r'(?=[（(])', '\n', text, count=1)
            return result

        # For axis titles, insert line breaks to prevent overlap
        display_text = text
        if axis and max_line_chars:
            display_text = _insert_breaks(text, max_line_chars)

        # Single paragraph, single run with \n inside the text.
        # Both Office and WPS render \n as line breaks within one text box.
        # Do NOT use multiple <p> paragraphs — WPS renders them as separate
        # overlapping text boxes on axis titles.
        run = RegularTextRun(rPr=deepcopy(rpr), t=display_text)

        inner_body = RichTextProperties(rot=-5400000) if axis else RichTextProperties()
        para = Paragraph(
            pPr=ParagraphProperties(defRPr=deepcopy(rpr)),
            r=[run],
        )
        rich = RichText(bodyPr=inner_body, p=[para])

        # Outer txPr: Office reads rotation from here for axis titles
        if axis:
            outer_body = RichTextProperties(rot=-5400000)
            txPr = RichText(
                bodyPr=outer_body,
                p=[Paragraph(pPr=ParagraphProperties(defRPr=deepcopy(rpr)))],
            )
            return Title(tx=Text(rich=rich), txPr=txPr)
        return Title(tx=Text(rich=rich))


# Initialize font resolver
font_resolver = FontResolver()

# Legacy font constants for backward compatibility
FONT_CJK = font_resolver.font_cjk
FONT_LATIN = font_resolver.font_latin
FONT_NAME = font_resolver.font_name
HEADER_BOLD = font_resolver.header_bold


# ============================================================
# §2  Color Tokens (Three-Color Rule)
# ============================================================

class ColorPalette:
    """Manages color tokens and palette switching."""
    
    def __init__(self):
        self._active_style = "professional"
        self._initialize_default_palette()
    
    def _initialize_default_palette(self):
        """Initialize default color palette."""
        self.primary = "1B2A4A"
        self.primary_light = "D6E4F0"
        self.secondary = self.primary_light
        self.accent_positive = "1B7D46"
        self.accent_negative = "C0392B"
        self.accent_warning = "D4820A"
        self.neutral_900 = "37352F"
        self.neutral_600 = "8C8A84"
        self.neutral_200 = "E9E9E8"
        self.neutral_100 = "F7F7F5"
        self.neutral_50 = "FAFAF9"
        self.neutral_0 = "FFFFFF"
        self.header_text = "FFFFFF"
        self.chart_colors = [self.primary, self.accent_positive, self.accent_warning, 
                            self.accent_negative, self.neutral_600]
        self.cf_positive_bg = "E8F5E9"
        self.cf_negative_bg = "FDEDEC"
        self.cf_warning_bg = "FEF9E7"
    
    def apply_palette(self, palette: Dict[str, str], style: str):
        """Apply a palette dict to all color tokens."""
        self.primary = palette["PRIMARY"]
        self.primary_light = palette["PRIMARY_LIGHT"]
        self.secondary = palette["SECONDARY"]
        self.accent_positive = palette["ACCENT_POSITIVE"]
        self.accent_negative = palette["ACCENT_NEGATIVE"]
        self.accent_warning = palette["ACCENT_WARNING"]
        self.neutral_900 = palette["NEUTRAL_900"]
        self.neutral_600 = palette["NEUTRAL_600"]
        self.neutral_200 = palette["NEUTRAL_200"]
        self.neutral_100 = palette["NEUTRAL_100"]
        self.neutral_50 = palette["NEUTRAL_50"]
        self.neutral_0 = palette["NEUTRAL_0"]
        self.header_text = palette.get("HEADER_TEXT", "FFFFFF")
        self.chart_colors = palette["CHART_COLORS"]
        self.cf_positive_bg = palette.get("CF_POSITIVE_BG", "E8F5E9")
        self.cf_negative_bg = palette.get("CF_NEGATIVE_BG", "FDEDEC")
        self.cf_warning_bg = palette.get("CF_WARNING_BG", "FEF9E7")
        
        # Update conditional formatting fills with new accent colors
        global CF_POSITIVE_FILL, CF_POSITIVE_FONT
        global CF_NEGATIVE_FILL, CF_NEGATIVE_FONT
        global CF_WARNING_FILL, CF_WARNING_FONT
        
        CF_POSITIVE_FILL = PatternFill(bgColor=self.cf_positive_bg)
        CF_POSITIVE_FONT = Font(color=self.accent_positive)
        CF_NEGATIVE_FILL = PatternFill(bgColor=self.cf_negative_bg)
        CF_NEGATIVE_FONT = Font(color=self.accent_negative)
        CF_WARNING_FILL = PatternFill(bgColor=self.cf_warning_bg)
        CF_WARNING_FONT = Font(color=self.accent_warning)
        
        self._active_style = style
    
    def get_active_style(self) -> str:
        """Return the currently active style name."""
        return self._active_style
    
    def get_fill_header(self) -> PatternFill:
        """Get header fill pattern."""
        return PatternFill("solid", fgColor=self.primary)
    
    def get_fill_total(self) -> PatternFill:
        """Get total row fill pattern."""
        return PatternFill("solid", fgColor=self.secondary)
    
    def get_fill_data_row(self, row_index: int) -> PatternFill:
        """Get alternating row fill pattern."""
        color = self.neutral_0 if row_index % 2 == 0 else self.neutral_100
        return PatternFill("solid", fgColor=color)
    
    def get_cf_positive_fill(self) -> PatternFill:
        """Get positive conditional formatting fill."""
        return PatternFill(bgColor=self.cf_positive_bg)
    
    def get_cf_positive_font(self) -> Font:
        """Get positive conditional formatting font."""
        return Font(color=self.accent_positive)
    
    def get_cf_negative_fill(self) -> PatternFill:
        """Get negative conditional formatting fill."""
        return PatternFill(bgColor=self.cf_negative_bg)
    
    def get_cf_negative_font(self) -> Font:
        """Get negative conditional formatting font."""
        return Font(color=self.accent_negative)
    
    def get_cf_warning_fill(self) -> PatternFill:
        """Get warning conditional formatting fill."""
        return PatternFill(bgColor=self.cf_warning_bg)
    
    def get_cf_warning_font(self) -> Font:
        """Get warning conditional formatting font."""
        return Font(color=self.accent_warning)


# Initialize color palette
color_palette = ColorPalette()

# Legacy color constants for backward compatibility
PRIMARY = color_palette.primary
PRIMARY_LIGHT = color_palette.primary_light
SECONDARY = color_palette.secondary
ACCENT_POSITIVE = color_palette.accent_positive
ACCENT_NEGATIVE = color_palette.accent_negative
ACCENT_WARNING = color_palette.accent_warning
NEUTRAL_900 = color_palette.neutral_900
NEUTRAL_600 = color_palette.neutral_600
NEUTRAL_200 = color_palette.neutral_200
NEUTRAL_100 = color_palette.neutral_100
NEUTRAL_50 = color_palette.neutral_50
NEUTRAL_0 = color_palette.neutral_0
HEADER_TEXT = color_palette.header_text
CHART_COLORS = color_palette.chart_colors
CF_POSITIVE_FILL = color_palette.get_cf_positive_fill()
CF_POSITIVE_FONT = color_palette.get_cf_positive_font()
CF_NEGATIVE_FILL = color_palette.get_cf_negative_fill()
CF_NEGATIVE_FONT = color_palette.get_cf_negative_font()
CF_WARNING_FILL = color_palette.get_cf_warning_fill()
CF_WARNING_FONT = color_palette.get_cf_warning_font()
_ACTIVE_STYLE = color_palette._active_style


# ============================================================
# §2.1  Palette Integration
# ============================================================

def use_palette(prompt: str):
    """
    Auto-detect style from user prompt and switch all color tokens.
    Call this BEFORE creating any styles/cells.

    Three-step matching:
      1. Explicit style keywords → direct match
      2. Scene/content keywords → infer style
      3. No match → professional (safe default)

    Example:
        use_palette("帮我做一个温暖的销售月报")  # Chinese prompt example
        # → 'warm' palette applied
    """
    from templates.palettes import resolve_palette_with_info
    palette, style = resolve_palette_with_info(prompt)
    color_palette.apply_palette(palette, style)


def use_palette_explicit(style: str = "professional"):
    """
    Manually select a palette by style name.
    Available: professional, warm, elegant, creative, muji, aesop,
               kinfolk, celine, bottega, chanel, bloomberg, original_blue

    Example:
        use_palette_explicit("warm")
    """
    from templates.palettes import get_palette
    palette = get_palette(style)
    color_palette.apply_palette(palette, style)


def get_active_style() -> str:
    """Return the currently active style name."""
    return color_palette.get_active_style()


# ============================================================
# §3  Column Width Map
# ============================================================

COLUMN_WIDTHS = {
    "margin":      3,     # A col whitespace
    "id_short":    8,     # #, ID
    "name_cn":    16,     # Chinese name (2-4 chars)
    "name_en":    22,     # English name
    "description": 32,    # long text
    "number":     14,     # currency, amount
    "percentage": 12,     # %
    "date":       14,     # YYYY-MM-DD
    "status":     12,     # short label
}


# ============================================================
# §4  Number Formats
# ============================================================

FORMATS = {
    "integer":      "#,##0",
    "decimal_1":    "#,##0.0",
    "decimal_2":    "#,##0.00",
    "percentage":   "0.0%",
    "currency_cny": "¥#,##0.00",
    "currency_usd": "$#,##0.00",
    "date":         "YYYY-MM-DD",
}


# ============================================================
# §5  Style Factories
# ============================================================

class StyleFactory:
    """Factory for creating styles with consistent design tokens."""
    
    def __init__(self, font_resolver: FontResolver, color_palette: ColorPalette):
        self.font_resolver = font_resolver
        self.color_palette = color_palette
    
    def font_title(self) -> Font:
        """16pt title font — left-aligned, no fill."""
        return self.font_resolver.get_font_title()
    
    def font_header(self) -> Font:
        """11pt header font — text color on primary background."""
        return self.font_resolver.get_font_header()
    
    def font_subheader(self) -> Font:
        """11pt sub-header — primary color text."""
        return self.font_resolver.get_font_subheader()
    
    def font_body(self) -> Font:
        """11pt body text."""
        return self.font_resolver.get_font_body()
    
    def font_caption(self) -> Font:
        """9pt caption / footnote."""
        return self.font_resolver.get_font_caption()
    
    def font_kpi(self) -> Font:
        """22pt big KPI number."""
        return self.font_resolver.get_font_kpi()
    
    def font_kpi_label(self) -> Font:
        """9pt KPI label."""
        return self.font_resolver.get_font_kpi_label()
    
    def fill_header(self) -> PatternFill:
        """Header fill pattern."""
        return self.color_palette.get_fill_header()
    
    def fill_total(self) -> PatternFill:
        """Total row fill pattern."""
        return self.color_palette.get_fill_total()
    
    def fill_data_row(self, row_index: int) -> PatternFill:
        """Alternating row fill pattern."""
        return self.color_palette.get_fill_data_row(row_index)
    
    def border_header(self) -> Border:
        """Thin bottom border under header row."""
        return Border(bottom=Side(style="thin", color=NEUTRAL_200))
    
    def border_total(self) -> Border:
        """Medium top border above totals row."""
        return Border(top=Side(style="medium", color=NEUTRAL_200))
    
    def align_title(self) -> Alignment:
        """Title alignment."""
        return Alignment(horizontal="left", vertical="center")
    
    def align_header(self) -> Alignment:
        """Header alignment."""
        return Alignment(horizontal="center", vertical="center", wrap_text=True)
    
    def align_number(self) -> Alignment:
        """Number alignment."""
        return Alignment(horizontal="right", vertical="center")
    
    def align_text(self) -> Alignment:
        """Text alignment."""
        return Alignment(horizontal="left", vertical="center")
    
    def align_date(self) -> Alignment:
        """Date alignment."""
        return Alignment(horizontal="center", vertical="center")


# Initialize style factory
style_factory = StyleFactory(font_resolver, color_palette)

# Legacy style factory functions for backward compatibility
def font_title():
    """16pt title font — left-aligned, no fill."""
    return style_factory.font_title()

def font_header():
    """11pt header font — text color on primary background."""
    return style_factory.font_header()

def font_subheader():
    """11pt sub-header — primary color text."""
    return style_factory.font_subheader()

def font_body():
    """11pt body text."""
    return style_factory.font_body()

def font_caption():
    """9pt caption / footnote."""
    return style_factory.font_caption()

def font_kpi():
    """22pt big KPI number."""
    return style_factory.font_kpi()

def font_kpi_label():
    """9pt KPI label."""
    return style_factory.font_kpi_label()

def fill_header():
    """Header fill pattern."""
    return style_factory.fill_header()

def fill_total():
    """Total row fill pattern."""
    return style_factory.fill_total()

def fill_data_row(row_index: int):
    """Alternating row: even=white, odd=warm-white."""
    return style_factory.fill_data_row(row_index)

def border_header():
    """Thin bottom border under header row."""
    return style_factory.border_header()

def border_total():
    """Medium top border above totals row."""
    return style_factory.border_total()

def align_title():
    """Title alignment."""
    return style_factory.align_title()

def align_header():
    """Header alignment."""
    return style_factory.align_header()

def align_number():
    """Number alignment."""
    return style_factory.align_number()

def align_text():
    """Text alignment."""
    return style_factory.align_text()

def align_date():
    """Date alignment."""
    return style_factory.align_date()

def make_chart_title(text, size_pt=12, bold=True, axis=False, max_line_chars=6):
    """
    Build a chart Title with font baked into <tx><rich><defRPr>/<rPr>.
    Ensures WPS and Office render identical font name and size.
    Uses FONT_NAME and HEADER_BOLD from §1 — no hardcoded font names.

    Args:
        axis: If True, set bodyPr rot=-5400000 (rotate -90°) for Y-axis titles.
        max_line_chars: For axis titles, auto-insert line breaks (\n) when text
              exceeds this length. Breaks at parentheses boundaries.
              The text stays in ONE run inside ONE paragraph — this prevents
              WPS/Office from creating separate overlapping text boxes.
              Set to 0 or None to disable.

    Key insight: Multiple <p> paragraphs in axis titles cause WPS to render
    them as stacked overlapping text boxes. Instead, we use a SINGLE <r> run
    with \\n line breaks inside the text, which both Office and WPS render
    as line breaks within the same text box.
    """
    return font_resolver.make_chart_title(text, size_pt, bold, axis, max_line_chars)


# ============================================================
# §6  Sheet Setup Helpers
# ============================================================

ROW_HEIGHTS = {
    "margin":   15,   # row 1 top whitespace
    "title":    32,   # row 2
    "spacer":    8,   # row 3
    "header":   28,   # row 4
    "data":     22,   # data rows
    "total":    26,   # totals row
}


class SheetSetup:
    """Handles sheet initialization and styling operations."""
    
    def __init__(self, style_factory: StyleFactory):
        self.style_factory = style_factory
    
    def setup_sheet(self, ws, title: str = None, last_col: int = None):
        """
        Apply standard sheet setup:
          - hide grid lines
          - set margin column A width
          - set row 1/2/3 heights
          - optionally write & style title at B2
        """
        ws.sheet_view.showGridLines = False
        ws.column_dimensions["A"].width = COLUMN_WIDTHS["margin"]
        ws.row_dimensions[1].height = ROW_HEIGHTS["margin"]
        ws.row_dimensions[2].height = ROW_HEIGHTS["title"]
        ws.row_dimensions[3].height = ROW_HEIGHTS["spacer"]

        if title and last_col:
            ws.merge_cells(start_row=2, start_column=2, end_row=2, end_column=last_col)
            cell = ws.cell(row=2, column=2, value=title)
            cell.font = self.style_factory.font_title()
            cell.alignment = self.style_factory.align_title()
    
    def style_header_row(self, ws, row_num: int, col_start: int, col_end: int):
        """Apply header style to a row range."""
        for col in range(col_start, col_end + 1):
            cell = ws.cell(row=row_num, column=col)
            cell.fill = self.style_factory.fill_header()
            cell.font = self.style_factory.font_header()
            cell.alignment = self.style_factory.align_header()
            cell.border = self.style_factory.border_header()
        ws.row_dimensions[row_num].height = ROW_HEIGHTS["header"]
    
    def style_data_row(self, ws, row_num: int, col_start: int, col_end: int, row_index: int):
        """Apply data row style (alternating fill)."""
        fill = self.style_factory.fill_data_row(row_index)
        for col in range(col_start, col_end + 1):
            cell = ws.cell(row=row_num, column=col)
            cell.fill = fill
            cell.font = self.style_factory.font_body()
        ws.row_dimensions[row_num].height = ROW_HEIGHTS["data"]
    
    def style_total_row(self, ws, row_num: int, col_start: int, col_end: int):
        """Apply totals row style."""
        for col in range(col_start, col_end + 1):
            cell = ws.cell(row=row_num, column=col)
            cell.fill = self.style_factory.fill_total()
            cell.font = self.style_factory.font_subheader()
            cell.border = self.style_factory.border_total()
        ws.row_dimensions[row_num].height = ROW_HEIGHTS["total"]


# Initialize sheet setup
sheet_setup = SheetSetup(style_factory)

# Legacy sheet setup functions for backward compatibility
def setup_sheet(ws, title: str = None, last_col: int = None):
    """Apply standard sheet setup."""
    return sheet_setup.setup_sheet(ws, title, last_col)

def style_header_row(ws, row_num: int, col_start: int, col_end: int):
    """Apply header style to a row range."""
    return sheet_setup.style_header_row(ws, row_num, col_start, col_end)

def style_data_row(ws, row_num: int, col_start: int, col_end: int, row_index: int):
    """Apply data row style (alternating fill)."""
    return sheet_setup.style_data_row(ws, row_num, col_start, col_end, row_index)

def style_total_row(ws, row_num: int, col_start: int, col_end: int):
    """Apply totals row style."""
    return sheet_setup.style_total_row(ws, row_num, col_start, col_end)


# ============================================================
# §6.1  Chart Factory Functions
# ============================================================

class ChartFactory:
    """Factory for creating charts with consistent styling."""
    
    def __init__(self, color_palette: ColorPalette):
        self.color_palette = color_palette
    
    def create_bar_chart(self, chart_type="col", grouping="clustered", gap_width=80,
                         overlap=100, style=10, width=18, height=10, **kwargs):
        """
        Create a BarChart with sane defaults that prevent the "thin bar" / offset bug.

        Key fixes baked in:
          - gapWidth=80 (default 150 → bars too thin)
          - overlap=100 (bars fill their slot, no empty gap for line series)

        Returns an openpyxl BarChart ready for add_data / set_categories.
        """
        from openpyxl.chart import BarChart
        chart = BarChart()
        chart.type = chart_type
        chart.grouping = grouping
        chart.gapWidth = gap_width
        chart.overlap = overlap
        chart.style = style
        chart.width = width
        chart.height = height
        return chart
    
    def create_line_chart(self, style=10, width=18, height=11, **kwargs):
        """Create a LineChart with standard defaults."""
        from openpyxl.chart import LineChart
        chart = LineChart()
        chart.style = style
        chart.width = width
        chart.height = height
        return chart
    
    def create_pie_chart(self, style=10, width=14, height=10, **kwargs):
        """Create a PieChart with standard defaults."""
        from openpyxl.chart import PieChart
        chart = PieChart()
        chart.style = style
        chart.width = width
        chart.height = height
        return chart
    
    def setup_chart_titles(self, chart, title=None, y_title=None, x_title=None,
                           title_size=12, axis_size=10):
        """
        Set chart title and axis titles using make_chart_title() for
        cross-platform font consistency (Office + WPS).

        This is the ONLY correct way to set chart titles. Never do:
            chart.title = "some string"        # ← WRONG
            chart.y_axis.title = "some string" # ← WRONG

        Args:
            chart: openpyxl chart object
            title: main chart title (optional)
            y_title: Y-axis title (optional, auto-rotated -90°)
            x_title: X-axis title (optional)
            title_size: font size for main title (default 12)
            axis_size: font size for axis titles (default 10)
        """
        if title is not None:
            chart.title = font_resolver.make_chart_title(title, size_pt=title_size, bold=True)
        if y_title is not None:
            chart.y_axis.title = font_resolver.make_chart_title(y_title, size_pt=axis_size, bold=False, axis=True)
        if x_title is not None:
            chart.x_axis.title = font_resolver.make_chart_title(x_title, size_pt=axis_size, bold=False)
    
    def apply_chart_colors(self, chart, colors=None):
        """
        Apply palette colors to all series in a chart.
        Call AFTER add_data().

        Args:
            chart: openpyxl chart object (BarChart, LineChart, etc.)
            colors: list of hex color strings (default: CHART_COLORS)
        """
        if colors is None:
            colors = self.color_palette.chart_colors
        for i, series in enumerate(chart.series):
            color_hex = colors[i % len(colors)]
            series.graphicalProperties.solidFill = color_hex
            # For line charts, also set line color
            if hasattr(series.graphicalProperties, 'line') and series.graphicalProperties.line is not None:
                series.graphicalProperties.line.solidFill = color_hex
    
    def apply_pie_colors(self, chart, count, colors=None):
        """
        Apply palette colors to pie chart data points.
        Call AFTER add_data().

        Args:
            chart: openpyxl PieChart
            count: number of data points (slices)
            colors: list of hex color strings (default: CHART_COLORS)
        """
        from openpyxl.chart.series import DataPoint
        if colors is None:
            colors = self.color_palette.chart_colors
        for idx in range(count):
            pt = DataPoint(idx=idx)
            pt.graphicalProperties.solidFill = colors[idx % len(colors)]
            chart.series[0].data_points.append(pt)


# Initialize chart factory
chart_factory = ChartFactory(color_palette)

# Legacy chart factory functions for backward compatibility
def create_bar_chart(chart_type="col", grouping="clustered", gap_width=80,
                     overlap=100, style=10, width=18, height=10, **kwargs):
    """Create a BarChart with sane defaults."""
    return chart_factory.create_bar_chart(chart_type, grouping, gap_width, overlap, style, width, height, **kwargs)

def create_line_chart(style=10, width=18, height=11, **kwargs):
    """Create a LineChart with standard defaults."""
    return chart_factory.create_line_chart(style, width, height, **kwargs)

def create_pie_chart(style=10, width=14, height=10, **kwargs):
    """Create a PieChart with standard defaults."""
    return chart_factory.create_pie_chart(style, width, height, **kwargs)

def setup_chart_titles(chart, title=None, y_title=None, x_title=None,
                       title_size=12, axis_size=10):
    """Set chart title and axis titles."""
    return chart_factory.setup_chart_titles(chart, title, y_title, x_title, title_size, axis_size)

def apply_chart_colors(chart, colors=None):
    """Apply palette colors to all series in a chart."""
    return chart_factory.apply_chart_colors(chart, colors)

def apply_pie_colors(chart, count, colors=None):
    """Apply palette colors to pie chart data points."""
    return chart_factory.apply_pie_colors(chart, count, colors)


# ============================================================
# §7  Utility Functions
# ============================================================

def normalize_cell_value(value):
    """Normalize cell values: convert invisible whitespace variants to None."""
    if value is None:
        return None
    if isinstance(value, str):
        stripped = value.strip().replace("\xa0", "").replace("\u200b", "")
        if stripped == "":
            return None
    return value


def copy_style(source_cell, target_cell):
    """Copy all styling from source to target cell."""
    target_cell.font = copy(source_cell.font)
    target_cell.fill = copy(source_cell.fill)
    target_cell.border = copy(source_cell.border)
    target_cell.alignment = copy(source_cell.alignment)
    target_cell.number_format = source_cell.number_format


def auto_fit_columns(ws, min_width=8, max_width=28, header_row=None, data_start_row=None):
    """
    Auto-fit column widths based on DATA content (not header).
    Headers that exceed the computed width get wrap_text=True instead of stretching the column.

    Args:
        ws: worksheet
        min_width: minimum column width (default 8)
        max_width: maximum column width (default 28)
        header_row: row number of the header (auto-detected if None)
        data_start_row: first data row (auto-detected as header_row + 1 if None)
    """
    import unicodedata

    def _display_width(text):
        """Estimate display width: CJK chars count as ~1.7, others as 1."""
        if text is None:
            return 0
        s = str(text)
        w = 0
        for ch in s:
            if unicodedata.east_asian_width(ch) in ('W', 'F'):
                w += 1.7
            else:
                w += 1
        return w

    # Auto-detect header row: first row with data starting from column B
    if header_row is None:
        for row in range(1, ws.max_row + 1):
            val = ws.cell(row=row, column=2).value
            if val is not None:
                header_row = row
                break
        if header_row is None:
            return

    if data_start_row is None:
        data_start_row = header_row + 1

    for col_cells in ws.iter_cols(min_col=1, max_col=ws.max_column, min_row=data_start_row, max_row=ws.max_row):
        if not col_cells:
            continue
        col_letter = col_cells[0].column_letter

        # Skip margin column A
        if col_letter == 'A':
            continue

        # Width based on data content only
        max_data_w = max((_display_width(c.value) for c in col_cells), default=0)
        width = min(max_width, max(min_width, max_data_w + 2))
        ws.column_dimensions[col_letter].width = width

        # If header text is wider than computed column width, wrap it
        header_cell = ws.cell(row=header_row, column=col_cells[0].column)
        header_w = _display_width(header_cell.value)
        if header_w > width:
            current_align = header_cell.alignment
            header_cell.alignment = Alignment(
                horizontal=current_align.horizontal or "center",
                vertical=current_align.vertical or "center",
                wrap_text=True,
            )