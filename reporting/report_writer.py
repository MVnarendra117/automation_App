"""
Writes results back into a COPY of the original workbook's layout (so QA
sees results in the exact sheet shape they already know), plus a separate
diagnostic report with the full step trail and screenshot paths.
"""
import openpyxl
from openpyxl.styles import Font, PatternFill

from core.models import TestCaseResult


def write_back_to_original(original_path: str, out_path: str, results: list[TestCaseResult]) -> None:
    wb = openpyxl.load_workbook(original_path)
    ws = wb.active

    header_row = None
    for r in range(1, min(ws.max_row, 30) + 1):
        vals = [str(ws.cell(row=r, column=c).value or "").strip().lower() for c in range(1, ws.max_column + 1)]
        if "testcase name" in vals and "step no" in vals:
            header_row = r
            break
    if header_row is None:
        raise ValueError("Could not find header row in original workbook for write-back")

    name_col = None
    for c in range(1, ws.max_column + 1):
        if str(ws.cell(row=header_row, column=c).value or "").strip().lower() == "testcase name":
            name_col = c
            break

    status_col = ws.max_column + 1
    ws.cell(row=header_row, column=status_col, value="Status").font = Font(bold=True)

    results_queues: dict[str, list[TestCaseResult]] = {}
    for res_item in results:
        results_queues.setdefault(res_item.test_case, []).append(res_item)
    current_status = None
    green = PatternFill(start_color="C6EFCE", end_color="C6EFCE", fill_type="solid")
    red = PatternFill(start_color="FFC7CE", end_color="FFC7CE", fill_type="solid")
    gray = PatternFill(start_color="D9D9D9", end_color="D9D9D9", fill_type="solid")

    for r in range(header_row + 1, ws.max_row + 1):
        name = ws.cell(row=r, column=name_col).value
        if name:
            q = results_queues.get(str(name).strip())
            res = q.pop(0) if q else None
            current_status = res.status if res else "NOT RUN"
        cell = ws.cell(row=r, column=status_col, value=current_status)
        cell.fill = {"PASS": green, "FAIL": red}.get(current_status, gray)

    wb.save(out_path)


def write_diagnostic_report(results: list[TestCaseResult], out_path: str) -> None:
    import os
    from openpyxl.drawing.image import Image

    wb = openpyxl.Workbook()
    ws = wb.active
    ws.title = "Diagnostics & Screenshots"
    headers = ["Test Case", "Status", "Duration (s)", "Step No", "Action", "Step Status",
               "Locator Tier", "Detail/Error", "Screenshot Image", "Screenshot Path"]
    for c, h in enumerate(headers, start=1):
        ws.cell(row=1, column=c, value=h).font = Font(bold=True)

    r = 2
    for tc in results:
        if not tc.step_results:
            ws.cell(row=r, column=1, value=tc.test_case)
            ws.cell(row=r, column=2, value=tc.status)
            ws.cell(row=r, column=8, value=tc.error)
            r += 1
            continue
        for step in tc.step_results:
            ws.cell(row=r, column=1, value=tc.test_case)
            ws.cell(row=r, column=2, value=tc.status)
            ws.cell(row=r, column=3, value=tc.duration_seconds)
            ws.cell(row=r, column=4, value=step.step_no)
            ws.cell(row=r, column=5, value=step.action_type)
            ws.cell(row=r, column=6, value=step.status)
            ws.cell(row=r, column=7, value=step.locator_tier_used)
            ws.cell(row=r, column=8, value=step.detail)
            ws.cell(row=r, column=10, value=step.screenshot_path)

            if step.screenshot_path and os.path.exists(step.screenshot_path):
                try:
                    img = Image(step.screenshot_path)
                    img.width = 160
                    img.height = 90
                    ws.add_image(img, f"I{r}")
                    ws.row_dimensions[r].height = 72
                except Exception:
                    ws.cell(row=r, column=9, value="[Image Error]")

            r += 1

    for col, width in zip("ABCDEFGHIJ", [30, 10, 12, 8, 15, 10, 18, 45, 24, 40]):
        ws.column_dimensions[col].width = width

    wb.save(out_path)


def create_screenshots_zip(results: list[TestCaseResult], zip_out_path: str, log_file_path: str | None = None) -> str:
    import os
    import zipfile

    with zipfile.ZipFile(zip_out_path, "w", zipfile.ZIP_DEFLATED) as zf:
        # Include overall suite execution log if available
        actual_log = log_file_path
        if not actual_log or not os.path.exists(actual_log):
            default_log = os.path.join("logs", "latest_execution.log")
            if os.path.exists(default_log):
                actual_log = default_log
        if actual_log and os.path.exists(actual_log):
            zf.write(actual_log, arcname="Live_Execution_Logs.log")

        seen_tc_dirs: dict[str, int] = {}
        seen_arc_names: set[str] = set()

        def _unique_arc(candidate: str) -> str:
            if candidate not in seen_arc_names:
                seen_arc_names.add(candidate)
                return candidate
            base, ext = os.path.splitext(candidate)
            idx = 2
            while f"{base}_{idx}{ext}" in seen_arc_names:
                idx += 1
            unique_name = f"{base}_{idx}{ext}"
            seen_arc_names.add(unique_name)
            return unique_name

        for tc in results:
            base_clean = "".join(c if c.isalnum() or c in ("_", "-") else "_" for c in tc.test_case) or "TestCase"
            tc_ord = seen_tc_dirs.get(base_clean, 0) + 1
            seen_tc_dirs[base_clean] = tc_ord
            tc_clean = base_clean if tc_ord == 1 else f"{base_clean}__{tc_ord}"
            # Include individual test case log file if generated
            if getattr(tc, "log_file_path", None) and os.path.exists(tc.log_file_path):
                zf.write(tc.log_file_path, arcname=_unique_arc(f"{tc_clean}/test_case.log"))
            for step in tc.step_results:
                if step.screenshot_path and os.path.exists(step.screenshot_path):
                    arc_name = _unique_arc(f"{tc_clean}/Step_{step.step_no}_{step.action_type}_{step.status}.png")
                    zf.write(step.screenshot_path, arcname=arc_name)
            if tc.screenshot_path and os.path.exists(tc.screenshot_path):
                arc_name = _unique_arc(f"{tc_clean}/FAILURE_{tc_clean}.png")
                zf.write(tc.screenshot_path, arcname=arc_name)
    return zip_out_path


# ==============================================================================
# PER-TEST-CASE STEP-WISE EXPORTS (Word .docx, PDF .pdf, Excel .xlsx)
# One screenshot per page in Word & PDF (Landscape A4 for crisp 16:9 viewing)
# ==============================================================================

def _safe_filename_stem(name: str, max_len: int = 80) -> str:
    cleaned = "".join(c if c.isalnum() or c in ("_", "-") else "_" for c in (name or "TestCase"))
    while "__" in cleaned:
        cleaned = cleaned.replace("__", "_")
    cleaned = cleaned.strip("_") or "TestCase"
    return cleaned[:max_len]


def _prepare_report_image_bytes(
    img_path: str,
    max_width: int = 1600,
    quality: int = 92,
) -> tuple[bytes, int, int] | None:
    """Loads an image and returns high-quality JPEG bytes + pixel dimensions."""
    import io
    import os

    if not img_path or not os.path.exists(img_path):
        return None
    try:
        from PIL import Image as PILImage

        with PILImage.open(img_path) as im:
            if im.width > max_width:
                new_h = max(1, int(round(im.height * (max_width / float(im.width)))))
                im = im.resize((max_width, new_h), PILImage.Resampling.LANCZOS)
            if im.mode != "RGB":
                im = im.convert("RGB")
            w, h = im.size
            buf = io.BytesIO()
            im.save(buf, format="JPEG", quality=quality, subsampling=0, optimize=True)
            return buf.getvalue(), w, h
    except Exception:
        try:
            with open(img_path, "rb") as f:
                data = f.read()
            return data, 1920, 1080
        except Exception:
            return None


def _fit_box(img_w: int, img_h: int, max_w: float, max_h: float) -> tuple[float, float]:
    """Scales (img_w, img_h) proportionally to fit inside (max_w, max_h)."""
    if img_w <= 0 or img_h <= 0:
        return max_w, max_h
    scale = min(max_w / float(img_w), max_h / float(img_h))
    return img_w * scale, img_h * scale


def _status_hex_palette(status: str) -> tuple[str, str, str]:
    """Returns (bg_hex, border_hex, text_hex) without leading '#'."""
    st_up = (status or "").upper()
    if st_up in ("PASS", "OK"):
        return "ECFDF5", "10B981", "065F46"
    if st_up == "FAIL":
        return "FFF1F2", "F43F5E", "9F1239"
    if st_up == "STOPPED":
        return "FFFBEB", "F59E0B", "92400E"
    return "F4F4F5", "A1A1AA", "3F3F46"


def _step_label(step) -> str:
    raw = (getattr(step, "raw_text", "") or "").strip()
    if raw:
        return raw
    target = (getattr(step, "target", "") or "").strip()
    if target:
        return target
    return getattr(step, "action_type", "") or "Step"


def build_testcase_result_from_folder(tc_folder_path: str) -> TestCaseResult:
    """Reconstructs a step-ordered TestCaseResult from a History screenshot folder."""
    import os
    import re
    from core.models import StepResult

    tc_name = os.path.basename(os.path.normpath(tc_folder_path)) or "TestCase"
    step_files: list[tuple[int, str, str]] = []
    other_files: list[str] = []
    failure_files: list[str] = []

    if os.path.isdir(tc_folder_path):
        for entry in sorted(os.listdir(tc_folder_path)):
            full = os.path.join(tc_folder_path, entry)
            if os.path.isfile(full) and entry.lower().endswith((".png", ".jpg", ".jpeg")):
                m = re.match(r"step_(\d+)(?:_(.+))?\.(?:png|jpe?g)$", entry, flags=re.IGNORECASE)
                if m:
                    step_no = int(m.group(1))
                    action_raw = (m.group(2) or "STEP").replace("_", " ").strip().upper()
                    step_files.append((step_no, action_raw, full))
                else:
                    other_files.append(full)
            elif os.path.isdir(full) and entry.lower() == "failures":
                for f_entry in sorted(os.listdir(full)):
                    f_full = os.path.join(full, f_entry)
                    if os.path.isfile(f_full) and f_entry.lower().endswith((".png", ".jpg", ".jpeg")):
                        failure_files.append(f_full)

    step_files.sort(key=lambda item: (item[0], item[2]))
    step_results: list[StepResult] = []
    for step_no, action_raw, full in step_files:
        step_results.append(
            StepResult(
                step_no=step_no,
                action_type=action_raw,
                status="FAIL" if failure_files and step_no == step_files[-1][0] else "OK",
                detail="",
                screenshot_path=full,
                raw_text=os.path.basename(full),
            )
        )
    next_no = (step_files[-1][0] + 1) if step_files else 1
    for full in other_files:
        step_results.append(
            StepResult(
                step_no=next_no,
                action_type="SCREENSHOT",
                status="OK",
                screenshot_path=full,
                raw_text=os.path.basename(full),
            )
        )
        next_no += 1

    log_path = os.path.join(tc_folder_path, "test_case.log")
    error_text = ""
    if os.path.isfile(log_path):
        try:
            with open(log_path, "r", encoding="utf-8", errors="replace") as lf:
                for line in lf:
                    if "FAILED" in line or "Error:" in line or "Exception" in line:
                        error_text = line.strip()
        except Exception:
            pass

    status = "FAIL" if failure_files else "PASS"
    return TestCaseResult(
        test_case=tc_name,
        client="",
        status=status,
        error=error_text if status == "FAIL" else "",
        step_results=step_results,
        duration_seconds=0.0,
        screenshot_path=failure_files[0] if failure_files else "",
        screenshots=[s.screenshot_path for s in step_results if s.screenshot_path] + failure_files,
        log_file_path=log_path if os.path.isfile(log_path) else "",
    )


def build_testcase_docx(tc: TestCaseResult) -> bytes:
    """Builds a step-wise Landscape A4 Word document (.docx) with 1 screenshot per page."""
    import datetime
    import io
    import os
    from docx import Document
    from docx.enum.section import WD_ORIENT
    from docx.enum.table import WD_TABLE_ALIGNMENT, WD_ALIGN_VERTICAL
    from docx.enum.text import WD_ALIGN_PARAGRAPH
    from docx.oxml import OxmlElement, parse_xml
    from docx.oxml.ns import nsdecls, qn
    from docx.shared import Inches, Pt, RGBColor

    def _set_cell_bg(cell, hex_color: str) -> None:
        shading = parse_xml(f'<w:shd {nsdecls("w")} w:fill="{hex_color}"/>')
        cell._tc.get_or_add_tcPr().append(shading)

    def _set_cell_borders(cell, color: str = "D4D4D8", sz: str = "4") -> None:
        tc_pr = cell._tc.get_or_add_tcPr()
        borders = OxmlElement("w:tcBorders")
        for edge in ("top", "left", "bottom", "right"):
            el = OxmlElement(f"w:{edge}")
            el.set(qn("w:val"), "single")
            el.set(qn("w:sz"), sz)
            el.set(qn("w:space"), "0")
            el.set(qn("w:color"), color)
            borders.append(el)
        tc_pr.append(borders)

    def _set_cell_margins(cell, top: int = 80, bottom: int = 80, left: int = 120, right: int = 120) -> None:
        tc_pr = cell._tc.get_or_add_tcPr()
        mar = OxmlElement("w:tcMar")
        for edge, val in (("top", top), ("bottom", bottom), ("left", left), ("right", right)):
            node = OxmlElement(f"w:{edge}")
            node.set(qn("w:w"), str(val))
            node.set(qn("w:type"), "dxa")
            mar.append(node)
        tc_pr.append(mar)

    doc = Document()
    section = doc.sections[0]
    section.orientation = WD_ORIENT.LANDSCAPE
    section.page_width = Inches(11.69)
    section.page_height = Inches(8.27)
    section.top_margin = Inches(0.45)
    section.bottom_margin = Inches(0.45)
    section.left_margin = Inches(0.55)
    section.right_margin = Inches(0.55)

    normal_style = doc.styles["Normal"]
    normal_style.font.name = "Calibri"
    normal_style.font.size = Pt(10)

    # ---- PAGE 1: Summary & Step Overview Table ----
    title_p = doc.add_paragraph()
    title_p.paragraph_format.space_before = Pt(4)
    title_p.paragraph_format.space_after = Pt(2)
    t_run = title_p.add_run(tc.test_case)
    t_run.bold = True
    t_run.font.size = Pt(18)
    t_run.font.color.rgb = RGBColor(0x11, 0x18, 0x27)

    sub_p = doc.add_paragraph()
    sub_p.paragraph_format.space_after = Pt(10)
    sub_run = sub_p.add_run(
        f"Test Execution Evidence Report  •  Generated {datetime.datetime.now().strftime('%Y-%m-%d %H:%M:%S')}"
    )
    sub_run.font.size = Pt(9.5)
    sub_run.font.color.rgb = RGBColor(0x64, 0x74, 0x8B)

    bg_hex, brd_hex, txt_hex = _status_hex_palette(tc.status)
    sum_tbl = doc.add_table(rows=1, cols=4)
    sum_tbl.alignment = WD_TABLE_ALIGNMENT.CENTER
    sum_items = [
        ("STATUS", tc.status, bg_hex, brd_hex, txt_hex),
        ("DURATION", f"{tc.duration_seconds}s" if tc.duration_seconds else "—", "F8FAFC", "CBD5E1", "0F172A"),
        ("TOTAL STEPS", str(len(tc.step_results)), "F8FAFC", "CBD5E1", "0F172A"),
        ("SCREENSHOTS", str(sum(1 for s in tc.step_results if s.screenshot_path and os.path.exists(s.screenshot_path)) + (1 if tc.screenshot_path and os.path.exists(tc.screenshot_path) else 0)), "F8FAFC", "CBD5E1", "0F172A"),
    ]
    for idx, (label, val, cbg, cbrd, ctxt) in enumerate(sum_items):
        cell = sum_tbl.rows[0].cells[idx]
        _set_cell_bg(cell, cbg)
        _set_cell_borders(cell, cbrd, "6")
        _set_cell_margins(cell, 90, 90, 140, 140)
        p = cell.paragraphs[0]
        p.paragraph_format.space_after = Pt(2)
        rl = p.add_run(label + "\n")
        rl.font.size = Pt(7.5)
        rl.bold = True
        rl.font.color.rgb = RGBColor(0x64, 0x74, 0x8B)
        rv = p.add_run(val)
        rv.font.size = Pt(13)
        rv.bold = True
        rv.font.color.rgb = RGBColor.from_string(ctxt)

    if tc.error:
        doc.add_paragraph().paragraph_format.space_after = Pt(4)
        err_tbl = doc.add_table(rows=1, cols=1)
        err_cell = err_tbl.rows[0].cells[0]
        _set_cell_bg(err_cell, "FFF1F2")
        _set_cell_borders(err_cell, "F43F5E", "8")
        _set_cell_margins(err_cell, 90, 90, 140, 140)
        ep = err_cell.paragraphs[0]
        ep.paragraph_format.space_after = Pt(0)
        er1 = ep.add_run("FAILURE ERROR:  ")
        er1.bold = True
        er1.font.size = Pt(9.5)
        er1.font.color.rgb = RGBColor(0x9F, 0x12, 0x39)
        er2 = ep.add_run(str(tc.error))
        er2.font.size = Pt(9.5)
        er2.font.color.rgb = RGBColor(0x88, 0x13, 0x37)

    ov_hdr = doc.add_paragraph()
    ov_hdr.paragraph_format.space_before = Pt(14)
    ov_hdr.paragraph_format.space_after = Pt(6)
    oh_run = ov_hdr.add_run("Step Overview")
    oh_run.bold = True
    oh_run.font.size = Pt(12)
    oh_run.font.color.rgb = RGBColor(0x1E, 0x29, 0x3B)

    ov_tbl = doc.add_table(rows=1, cols=4)
    ov_tbl.alignment = WD_TABLE_ALIGNMENT.CENTER
    col_widths = [Inches(0.8), Inches(1.8), Inches(1.0), Inches(6.95)]
    headers = ["Step", "Action", "Status", "Instruction / Detail"]
    hdr_row = ov_tbl.rows[0]
    for i, text in enumerate(headers):
        cell = hdr_row.cells[i]
        cell.width = col_widths[i]
        _set_cell_bg(cell, "1E293B")
        _set_cell_borders(cell, "1E293B", "4")
        _set_cell_margins(cell, 70, 70, 100, 100)
        p = cell.paragraphs[0]
        p.paragraph_format.space_after = Pt(0)
        r = p.add_run(text)
        r.bold = True
        r.font.size = Pt(9)
        r.font.color.rgb = RGBColor(0xFF, 0xFF, 0xFF)

    for step in tc.step_results:
        row = ov_tbl.add_row()
        s_bg, _, s_txt = _status_hex_palette(step.status)
        desc = _step_label(step)
        if step.detail:
            desc = f"{desc}  —  {step.detail}"
        vals = [f"Step {step.step_no}", step.action_type or "", step.status or "", desc]
        for i, val in enumerate(vals):
            cell = row.cells[i]
            cell.width = col_widths[i]
            _set_cell_bg(cell, s_bg if i == 2 else "FFFFFF")
            _set_cell_borders(cell, "E2E8F0", "4")
            _set_cell_margins(cell, 55, 55, 100, 100)
            p = cell.paragraphs[0]
            p.paragraph_format.space_after = Pt(0)
            r = p.add_run(val)
            r.font.size = Pt(8.8)
            if i in (0, 2):
                r.bold = True
            if i == 2:
                r.font.color.rgb = RGBColor.from_string(s_txt)

    # ---- PAGES 2..N: 1 Step + 1 Big Screenshot per Page ----
    shown_paths: set[str] = set()
    for step in tc.step_results:
        doc.add_page_break()
        s_bg, s_brd, s_txt = _status_hex_palette(step.status)

        banner = doc.add_table(rows=1, cols=2)
        banner.alignment = WD_TABLE_ALIGNMENT.CENTER
        left_c, right_c = banner.rows[0].cells[0], banner.rows[0].cells[1]
        left_c.width = Inches(8.8)
        right_c.width = Inches(1.75)
        for c in (left_c, right_c):
            _set_cell_bg(c, s_bg)
            _set_cell_borders(c, s_brd, "8")
            _set_cell_margins(c, 75, 75, 130, 130)
            c.vertical_alignment = WD_ALIGN_VERTICAL.CENTER

        lp = left_c.paragraphs[0]
        lp.paragraph_format.space_after = Pt(0)
        lr = lp.add_run(f"Step {step.step_no}  —  {step.action_type}")
        lr.bold = True
        lr.font.size = Pt(12.5)
        lr.font.color.rgb = RGBColor(0x0F, 0x17, 0x2A)

        rp = right_c.paragraphs[0]
        rp.alignment = WD_ALIGN_PARAGRAPH.RIGHT
        rp.paragraph_format.space_after = Pt(0)
        rr = rp.add_run(f"STATUS: {step.status}")
        rr.bold = True
        rr.font.size = Pt(10.5)
        rr.font.color.rgb = RGBColor.from_string(s_txt)

        meta_p = doc.add_paragraph()
        meta_p.paragraph_format.space_before = Pt(6)
        meta_p.paragraph_format.space_after = Pt(4)
        m1 = meta_p.add_run("Instruction: ")
        m1.bold = True
        m1.font.size = Pt(9.5)
        m2 = meta_p.add_run(_step_label(step))
        m2.font.size = Pt(9.5)
        if step.locator_tier_used:
            m3 = meta_p.add_run(f"    |    Locator Tier: {step.locator_tier_used}")
            m3.font.size = Pt(9)
            m3.font.color.rgb = RGBColor(0x25, 0x63, 0xEB)

        if step.detail:
            det_p = doc.add_paragraph()
            det_p.paragraph_format.space_before = Pt(0)
            det_p.paragraph_format.space_after = Pt(6)
            d1 = det_p.add_run("Detail: ")
            d1.bold = True
            d1.font.size = Pt(9)
            d1.font.color.rgb = RGBColor(0x47, 0x55, 0x69)
            d2 = det_p.add_run(step.detail)
            d2.font.size = Pt(9)
            d2.font.color.rgb = RGBColor(0x47, 0x55, 0x69)

        if step.screenshot_path and os.path.exists(step.screenshot_path):
            shown_paths.add(os.path.abspath(step.screenshot_path))
            prepared = _prepare_report_image_bytes(step.screenshot_path, max_width=1600, quality=92)
            if prepared:
                img_bytes, iw, ih = prepared
                draw_w, _draw_h = _fit_box(iw, ih, max_w=10.35, max_h=5.45)
                pic_p = doc.add_paragraph()
                pic_p.alignment = WD_ALIGN_PARAGRAPH.CENTER
                pic_p.paragraph_format.space_before = Pt(4)
                pic_p.paragraph_format.space_after = Pt(2)
                pic_p.add_run().add_picture(io.BytesIO(img_bytes), width=Inches(draw_w))
            else:
                doc.add_paragraph("(Could not load screenshot image.)")
        else:
            no_p = doc.add_paragraph()
            no_p.paragraph_format.space_before = Pt(24)
            no_p.alignment = WD_ALIGN_PARAGRAPH.CENTER
            nr = no_p.add_run("No screenshot captured for this step.")
            nr.italic = True
            nr.font.color.rgb = RGBColor(0x64, 0x74, 0x8B)

    # Separate failure screenshot page if not already shown
    if tc.screenshot_path and os.path.exists(tc.screenshot_path) and os.path.abspath(tc.screenshot_path) not in shown_paths:
        doc.add_page_break()
        banner = doc.add_table(rows=1, cols=1)
        bc = banner.rows[0].cells[0]
        _set_cell_bg(bc, "FFF1F2")
        _set_cell_borders(bc, "F43F5E", "8")
        _set_cell_margins(bc, 80, 80, 140, 140)
        bp = bc.paragraphs[0]
        bp.paragraph_format.space_after = Pt(0)
        br = bp.add_run("FAILURE SCREENSHOT")
        br.bold = True
        br.font.size = Pt(12.5)
        br.font.color.rgb = RGBColor(0x9F, 0x12, 0x39)
        if tc.error:
            ep = doc.add_paragraph()
            ep.paragraph_format.space_before = Pt(6)
            ep.paragraph_format.space_after = Pt(6)
            er = ep.add_run(str(tc.error))
            er.font.size = Pt(9.5)
            er.font.color.rgb = RGBColor(0x88, 0x13, 0x37)
        prepared = _prepare_report_image_bytes(tc.screenshot_path, max_width=1600, quality=92)
        if prepared:
            img_bytes, iw, ih = prepared
            draw_w, _draw_h = _fit_box(iw, ih, max_w=10.35, max_h=5.45)
            pic_p = doc.add_paragraph()
            pic_p.alignment = WD_ALIGN_PARAGRAPH.CENTER
            pic_p.add_run().add_picture(io.BytesIO(img_bytes), width=Inches(draw_w))

    out = io.BytesIO()
    doc.save(out)
    return out.getvalue()


def build_testcase_pdf(tc: TestCaseResult) -> bytes:
    """Builds a step-wise Landscape A4 PDF document with 1 screenshot per page."""
    import datetime
    import html
    import io
    import os
    from reportlab.lib import colors
    from reportlab.lib.pagesizes import A4, landscape
    from reportlab.lib.styles import ParagraphStyle, getSampleStyleSheet
    from reportlab.lib.units import inch
    from reportlab.platypus import (
        Image as RLImage,
        PageBreak,
        Paragraph,
        SimpleDocTemplate,
        Spacer,
        Table,
        TableStyle,
    )

    page_w, page_h = landscape(A4)
    margin_x = 0.45 * inch
    margin_y = 0.42 * inch
    usable_w = page_w - 2 * margin_x

    def _draw_footer(canvas, doc_obj):
        canvas.saveState()
        canvas.setFont("Helvetica", 8)
        canvas.setFillColor(colors.HexColor("#64748B"))
        canvas.drawString(margin_x, 0.22 * inch, f"PAW Automation Studio  •  {tc.test_case[:80]}")
        canvas.drawRightString(page_w - margin_x, 0.22 * inch, f"Page {doc_obj.page}")
        canvas.restoreState()

    buf = io.BytesIO()
    doc = SimpleDocTemplate(
        buf,
        pagesize=(page_w, page_h),
        leftMargin=margin_x,
        rightMargin=margin_x,
        topMargin=margin_y,
        bottomMargin=0.45 * inch,
        title=tc.test_case,
    )

    styles = getSampleStyleSheet()
    title_style = ParagraphStyle("PawTitle", parent=styles["Title"], fontName="Helvetica-Bold", fontSize=18, textColor=colors.HexColor("#0F172A"), alignment=0, spaceAfter=3)
    sub_style = ParagraphStyle("PawSub", parent=styles["Normal"], fontName="Helvetica", fontSize=9, textColor=colors.HexColor("#64748B"), spaceAfter=10)
    h2_style = ParagraphStyle("PawH2", parent=styles["Heading2"], fontName="Helvetica-Bold", fontSize=11.5, textColor=colors.HexColor("#1E293B"), spaceBefore=12, spaceAfter=6)
    body_style = ParagraphStyle("PawBody", parent=styles["Normal"], fontName="Helvetica", fontSize=9, leading=12, textColor=colors.HexColor("#1E293B"))
    small_style = ParagraphStyle("PawSmall", parent=styles["Normal"], fontName="Helvetica", fontSize=8.5, leading=11, textColor=colors.HexColor("#475569"))
    err_style = ParagraphStyle("PawErr", parent=styles["Normal"], fontName="Helvetica", fontSize=9, leading=12, textColor=colors.HexColor("#881337"))

    story = []

    # ---- PAGE 1: Summary & Step Overview ----
    story.append(Paragraph(html.escape(tc.test_case), title_style))
    story.append(Paragraph(f"Test Execution Evidence Report  •  Generated {datetime.datetime.now().strftime('%Y-%m-%d %H:%M:%S')}", sub_style))

    bg_hex, brd_hex, txt_hex = _status_hex_palette(tc.status)
    shot_total = sum(1 for s in tc.step_results if s.screenshot_path and os.path.exists(s.screenshot_path)) + (
        1 if tc.screenshot_path and os.path.exists(tc.screenshot_path) else 0
    )
    sum_data = [[
        Paragraph(f'<font size="7" color="#64748B"><b>STATUS</b></font><br/><font size="13" color="#{txt_hex}"><b>{html.escape(tc.status)}</b></font>', body_style),
        Paragraph(f'<font size="7" color="#64748B"><b>DURATION</b></font><br/><font size="13" color="#0F172A"><b>{tc.duration_seconds}s</b></font>' if tc.duration_seconds else '<font size="7" color="#64748B"><b>DURATION</b></font><br/><font size="13" color="#0F172A"><b>—</b></font>', body_style),
        Paragraph(f'<font size="7" color="#64748B"><b>TOTAL STEPS</b></font><br/><font size="13" color="#0F172A"><b>{len(tc.step_results)}</b></font>', body_style),
        Paragraph(f'<font size="7" color="#64748B"><b>SCREENSHOTS</b></font><br/><font size="13" color="#0F172A"><b>{shot_total}</b></font>', body_style),
    ]]
    sum_tbl = Table(sum_data, colWidths=[usable_w / 4.0] * 4)
    sum_tbl.setStyle(TableStyle([
        ("BACKGROUND", (0, 0), (0, 0), colors.HexColor(f"#{bg_hex}")),
        ("BOX", (0, 0), (0, 0), 1.0, colors.HexColor(f"#{brd_hex}")),
        ("BACKGROUND", (1, 0), (3, 0), colors.HexColor("#F8FAFC")),
        ("GRID", (1, 0), (3, 0), 0.75, colors.HexColor("#CBD5E1")),
        ("TOPPADDING", (0, 0), (-1, -1), 8),
        ("BOTTOMPADDING", (0, 0), (-1, -1), 8),
        ("LEFTPADDING", (0, 0), (-1, -1), 12),
        ("RIGHTPADDING", (0, 0), (-1, -1), 12),
        ("VALIGN", (0, 0), (-1, -1), "MIDDLE"),
    ]))
    story.append(sum_tbl)

    if tc.error:
        story.append(Spacer(1, 8))
        err_tbl = Table([[Paragraph(f"<b>FAILURE ERROR:</b>  {html.escape(str(tc.error))}", err_style)]], colWidths=[usable_w])
        err_tbl.setStyle(TableStyle([
            ("BACKGROUND", (0, 0), (-1, -1), colors.HexColor("#FFF1F2")),
            ("BOX", (0, 0), (-1, -1), 1.0, colors.HexColor("#F43F5E")),
            ("TOPPADDING", (0, 0), (-1, -1), 8),
            ("BOTTOMPADDING", (0, 0), (-1, -1), 8),
            ("LEFTPADDING", (0, 0), (-1, -1), 10),
            ("RIGHTPADDING", (0, 0), (-1, -1), 10),
        ]))
        story.append(err_tbl)

    story.append(Paragraph("Step Overview", h2_style))
    ov_rows = [[
        Paragraph('<font color="#FFFFFF"><b>Step</b></font>', body_style),
        Paragraph('<font color="#FFFFFF"><b>Action</b></font>', body_style),
        Paragraph('<font color="#FFFFFF"><b>Status</b></font>', body_style),
        Paragraph('<font color="#FFFFFF"><b>Instruction / Detail</b></font>', body_style),
    ]]
    ov_style_cmds = [
        ("BACKGROUND", (0, 0), (-1, 0), colors.HexColor("#1E293B")),
        ("GRID", (0, 0), (-1, -1), 0.5, colors.HexColor("#E2E8F0")),
        ("TOPPADDING", (0, 0), (-1, -1), 5),
        ("BOTTOMPADDING", (0, 0), (-1, -1), 5),
        ("LEFTPADDING", (0, 0), (-1, -1), 7),
        ("RIGHTPADDING", (0, 0), (-1, -1), 7),
        ("VALIGN", (0, 0), (-1, -1), "TOP"),
    ]
    for row_idx, step in enumerate(tc.step_results, start=1):
        s_bg, _, s_txt = _status_hex_palette(step.status)
        desc = _step_label(step)
        if step.detail:
            desc = f"{desc} — {step.detail}"
        ov_rows.append([
            Paragraph(f"<b>Step {step.step_no}</b>", small_style),
            Paragraph(html.escape(step.action_type or ""), small_style),
            Paragraph(f'<font color="#{s_txt}"><b>{html.escape(step.status or "")}</b></font>', small_style),
            Paragraph(html.escape(desc), small_style),
        ])
        ov_style_cmds.append(("BACKGROUND", (2, row_idx), (2, row_idx), colors.HexColor(f"#{s_bg}")))
        if row_idx % 2 == 0:
            ov_style_cmds.append(("BACKGROUND", (0, row_idx), (1, row_idx), colors.HexColor("#F8FAFC")))
            ov_style_cmds.append(("BACKGROUND", (3, row_idx), (3, row_idx), colors.HexColor("#F8FAFC")))

    ov_tbl = Table(ov_rows, colWidths=[0.75 * inch, 1.75 * inch, 0.9 * inch, usable_w - 3.4 * inch], repeatRows=1)
    ov_tbl.setStyle(TableStyle(ov_style_cmds))
    story.append(ov_tbl)

    # ---- PAGES 2..N: 1 Step + 1 Big Screenshot per Page ----
    shown_paths: set[str] = set()
    for step in tc.step_results:
        story.append(PageBreak())
        s_bg, s_brd, s_txt = _status_hex_palette(step.status)
        b_tbl = Table(
            [[
                Paragraph(f'<font size="12" color="#0F172A"><b>Step {step.step_no}  —  {html.escape(step.action_type or "")}</b></font>', body_style),
                Paragraph(f'<font size="10" color="#{s_txt}"><b>STATUS: {html.escape(step.status or "")}</b></font>', ParagraphStyle("RightStat", parent=body_style, alignment=2)),
            ]],
            colWidths=[usable_w - 1.8 * inch, 1.8 * inch],
        )
        b_tbl.setStyle(TableStyle([
            ("BACKGROUND", (0, 0), (-1, -1), colors.HexColor(f"#{s_bg}")),
            ("BOX", (0, 0), (-1, -1), 1.0, colors.HexColor(f"#{s_brd}")),
            ("TOPPADDING", (0, 0), (-1, -1), 7),
            ("BOTTOMPADDING", (0, 0), (-1, -1), 7),
            ("LEFTPADDING", (0, 0), (-1, -1), 10),
            ("RIGHTPADDING", (0, 0), (-1, -1), 10),
            ("VALIGN", (0, 0), (-1, -1), "MIDDLE"),
        ]))
        story.append(b_tbl)
        story.append(Spacer(1, 6))

        instr_html = f"<b>Instruction:</b> {html.escape(_step_label(step))}"
        if step.locator_tier_used:
            instr_html += f' &nbsp;&nbsp;|&nbsp;&nbsp; <font color="#2563EB"><b>Locator Tier:</b> {html.escape(step.locator_tier_used)}</font>'
        story.append(Paragraph(instr_html, body_style))
        if step.detail:
            story.append(Spacer(1, 2))
            story.append(Paragraph(f"<b>Detail:</b> {html.escape(step.detail)}", small_style))
        story.append(Spacer(1, 8))

        if step.screenshot_path and os.path.exists(step.screenshot_path):
            shown_paths.add(os.path.abspath(step.screenshot_path))
            prepared = _prepare_report_image_bytes(step.screenshot_path, max_width=1600, quality=92)
            if prepared:
                img_bytes, iw, ih = prepared
                draw_w, draw_h = _fit_box(iw, ih, max_w=usable_w, max_h=5.55 * inch)
                rl_img = RLImage(io.BytesIO(img_bytes), width=draw_w, height=draw_h)
                rl_img.hAlign = "CENTER"
                frame_tbl = Table([[rl_img]], colWidths=[draw_w + 4])
                frame_tbl.setStyle(TableStyle([
                    ("BOX", (0, 0), (-1, -1), 0.75, colors.HexColor("#CBD5E1")),
                    ("LEFTPADDING", (0, 0), (-1, -1), 2),
                    ("RIGHTPADDING", (0, 0), (-1, -1), 2),
                    ("TOPPADDING", (0, 0), (-1, -1), 2),
                    ("BOTTOMPADDING", (0, 0), (-1, -1), 2),
                ]))
                frame_tbl.hAlign = "CENTER"
                story.append(frame_tbl)
            else:
                story.append(Paragraph("<i>(Could not load screenshot image.)</i>", small_style))
        else:
            story.append(Spacer(1, 24))
            story.append(Paragraph("<i>No screenshot captured for this step.</i>", ParagraphStyle("NoImg", parent=small_style, alignment=1)))

    # Separate failure screenshot page if not already shown
    if tc.screenshot_path and os.path.exists(tc.screenshot_path) and os.path.abspath(tc.screenshot_path) not in shown_paths:
        story.append(PageBreak())
        b_tbl = Table([[Paragraph('<font size="12" color="#9F1239"><b>FAILURE SCREENSHOT</b></font>', body_style)]], colWidths=[usable_w])
        b_tbl.setStyle(TableStyle([
            ("BACKGROUND", (0, 0), (-1, -1), colors.HexColor("#FFF1F2")),
            ("BOX", (0, 0), (-1, -1), 1.0, colors.HexColor("#F43F5E")),
            ("TOPPADDING", (0, 0), (-1, -1), 8),
            ("BOTTOMPADDING", (0, 0), (-1, -1), 8),
            ("LEFTPADDING", (0, 0), (-1, -1), 10),
        ]))
        story.append(b_tbl)
        if tc.error:
            story.append(Spacer(1, 6))
            story.append(Paragraph(html.escape(str(tc.error)), err_style))
        story.append(Spacer(1, 8))
        prepared = _prepare_report_image_bytes(tc.screenshot_path, max_width=1600, quality=92)
        if prepared:
            img_bytes, iw, ih = prepared
            draw_w, draw_h = _fit_box(iw, ih, max_w=usable_w, max_h=5.55 * inch)
            rl_img = RLImage(io.BytesIO(img_bytes), width=draw_w, height=draw_h)
            rl_img.hAlign = "CENTER"
            story.append(rl_img)

    doc.build(story, onFirstPage=_draw_footer, onLaterPages=_draw_footer)
    return buf.getvalue()


def build_testcase_xlsx(tc: TestCaseResult) -> bytes:
    """Builds a single-test-case styled Excel report (.xlsx) with crisp embedded step images."""
    import io
    import os
    from openpyxl.drawing.image import Image as XLImage
    from openpyxl.styles import Alignment, Border, Side

    wb = openpyxl.Workbook()
    ws = wb.active
    ws.title = "Test Case Report"

    thin = Side(style="thin", color="CBD5E1")
    border = Border(left=thin, right=thin, top=thin, bottom=thin)
    hdr_fill = PatternFill(start_color="1E293B", end_color="1E293B", fill_type="solid")
    hdr_font = Font(bold=True, color="FFFFFF", size=10)
    green = PatternFill(start_color="ECFDF5", end_color="ECFDF5", fill_type="solid")
    red = PatternFill(start_color="FFF1F2", end_color="FFF1F2", fill_type="solid")
    amber = PatternFill(start_color="FFFBEB", end_color="FFFBEB", fill_type="solid")
    gray = PatternFill(start_color="F4F4F5", end_color="F4F4F5", fill_type="solid")

    status_fills = {"PASS": green, "OK": green, "FAIL": red, "STOPPED": amber}

    ws.merge_cells("A1:G1")
    ws["A1"] = tc.test_case
    ws["A1"].font = Font(bold=True, size=14, color="0F172A")
    ws.row_dimensions[1].height = 26

    ws["A2"] = "Status"
    ws["B2"] = tc.status
    ws["B2"].fill = status_fills.get(tc.status, gray)
    ws["B2"].font = Font(bold=True)
    ws["C2"] = "Duration (s)"
    ws["D2"] = tc.duration_seconds
    ws["E2"] = "Steps"
    ws["F2"] = len(tc.step_results)
    if tc.error:
        ws["A3"] = "Error"
        ws.merge_cells("B3:G3")
        ws["B3"] = str(tc.error)
        ws["B3"].fill = red
        ws["B3"].alignment = Alignment(wrap_text=True, vertical="center")
        ws.row_dimensions[3].height = 28

    header_row = 5
    headers = ["Step No", "Action", "Instruction", "Status", "Locator Tier", "Detail / Error", "Screenshot"]
    for c_idx, h in enumerate(headers, start=1):
        cell = ws.cell(row=header_row, column=c_idx, value=h)
        cell.font = hdr_font
        cell.fill = hdr_fill
        cell.alignment = Alignment(horizontal="center" if c_idx in (1, 4) else "left", vertical="center")
        cell.border = border
    ws.row_dimensions[header_row].height = 24

    r_idx = header_row + 1
    shown_paths: set[str] = set()
    for step in tc.step_results:
        vals = [
            step.step_no,
            step.action_type,
            _step_label(step),
            step.status,
            step.locator_tier_used,
            step.detail,
            "",
        ]
        for c_idx, val in enumerate(vals, start=1):
            cell = ws.cell(row=r_idx, column=c_idx, value=val)
            cell.border = border
            cell.alignment = Alignment(wrap_text=True, vertical="center", horizontal="center" if c_idx in (1, 4) else "left")
            if c_idx == 4:
                cell.fill = status_fills.get(step.status, gray)
                cell.font = Font(bold=True)

        if step.screenshot_path and os.path.exists(step.screenshot_path):
            shown_paths.add(os.path.abspath(step.screenshot_path))
            prepared = _prepare_report_image_bytes(step.screenshot_path, max_width=1280, quality=90)
            if prepared:
                img_bytes, iw, ih = prepared
                draw_w, draw_h = _fit_box(iw, ih, max_w=520, max_h=292)
                xl_img = XLImage(io.BytesIO(img_bytes))
                xl_img.width = int(draw_w)
                xl_img.height = int(draw_h)
                ws.add_image(xl_img, f"G{r_idx}")
                ws.row_dimensions[r_idx].height = max(225, int(draw_h * 0.78))
            else:
                ws.cell(row=r_idx, column=7, value="[Image Error]")
        else:
            ws.row_dimensions[r_idx].height = 28
        r_idx += 1

    if tc.screenshot_path and os.path.exists(tc.screenshot_path) and os.path.abspath(tc.screenshot_path) not in shown_paths:
        ws.cell(row=r_idx, column=1, value="FAIL").fill = red
        ws.cell(row=r_idx, column=2, value="FAILURE")
        ws.cell(row=r_idx, column=3, value=str(tc.error or "Failure screenshot"))
        ws.cell(row=r_idx, column=4, value="FAIL").fill = red
        for c_idx in range(1, 8):
            ws.cell(row=r_idx, column=c_idx).border = border
            ws.cell(row=r_idx, column=c_idx).alignment = Alignment(wrap_text=True, vertical="center")
        prepared = _prepare_report_image_bytes(tc.screenshot_path, max_width=1280, quality=90)
        if prepared:
            img_bytes, iw, ih = prepared
            draw_w, draw_h = _fit_box(iw, ih, max_w=520, max_h=292)
            xl_img = XLImage(io.BytesIO(img_bytes))
            xl_img.width = int(draw_w)
            xl_img.height = int(draw_h)
            ws.add_image(xl_img, f"G{r_idx}")
            ws.row_dimensions[r_idx].height = max(225, int(draw_h * 0.78))

    for col, width in zip("ABCDEFG", [10, 18, 42, 12, 20, 42, 76]):
        ws.column_dimensions[col].width = width

    ws.freeze_panes = f"A{header_row + 1}"
    out = io.BytesIO()
    wb.save(out)
    return out.getvalue()
