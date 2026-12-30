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
# PER-TEST-CASE STEP-BY-STEP EXPORTERS (WORD / PDF / EXCEL)
# ==============================================================================

def safe_export_filename(name: str, fallback: str = "TestCase") -> str:
    cleaned = "".join(c if c.isalnum() or c in ("_", "-") else "_" for c in (name or "").strip())
    cleaned = cleaned.strip("_-")
    return cleaned[:90] or fallback


def _prepare_report_image(
    img_path: str,
    max_width: int = 1280,
    max_height: int = 900,
    quality: int = 82,
):
    """Returns (BytesIO jpeg_or_png, width_px, height_px) scaled proportionally."""
    import io
    import os

    if not img_path or not os.path.exists(img_path):
        return None
    try:
        from PIL import Image as PILImage

        with PILImage.open(img_path) as im:
            im.thumbnail((max_width, max_height))
            if im.mode != "RGB":
                im = im.convert("RGB")
            buf = io.BytesIO()
            im.save(buf, format="JPEG", quality=quality, optimize=True)
            w, h = im.size
            buf.seek(0)
            return buf, w, h
    except Exception:
        try:
            with open(img_path, "rb") as f:
                raw = f.read()
            return io.BytesIO(raw), 1280, 720
        except Exception:
            return None


def _status_colors(status: str) -> tuple[str, str, str]:
    """Returns (label, hex_fg, hex_bg) for a test case or step status."""
    st_up = str(status or "").upper()
    if st_up in ("PASS", "OK"):
        return "PASS", "065F46", "D1FAE5"
    if st_up == "FAIL":
        return "FAIL", "9F1239", "FFE4E6"
    if st_up == "STOPPED":
        return "STOPPED", "92400E", "FEF3C7"
    return (st_up or "SKIP"), "374151", "F3F4F6"


def build_testcase_result_from_folder(tc_folder_path: str):
    """Reconstructs a step-ordered TestCaseResult from a saved History folder."""
    import os
    import re
    from core.models import StepResult, TestCaseResult

    tc_name = os.path.basename(os.path.normpath(tc_folder_path)) or "TestCase"
    step_items: list[tuple[int, str, str, str]] = []
    failure_shot = ""
    all_shots: list[str] = []

    if os.path.isdir(tc_folder_path):
        for entry in sorted(os.listdir(tc_folder_path)):
            full = os.path.join(tc_folder_path, entry)
            if os.path.isfile(full) and entry.lower().endswith((".png", ".jpg", ".jpeg")):
                all_shots.append(full)
                m = re.match(r"step_(\d+)(?:_(.+))?\.(?:png|jpe?g)$", entry, re.IGNORECASE)
                if m:
                    step_no = int(m.group(1))
                    action_label = (m.group(2) or "STEP").replace("_", " ").upper()
                    step_items.append((step_no, action_label, "OK", full))
                else:
                    step_items.append((len(step_items) + 1000, os.path.splitext(entry)[0].upper(), "OK", full))

        fail_dir = os.path.join(tc_folder_path, "failures")
        if os.path.isdir(fail_dir):
            for entry in sorted(os.listdir(fail_dir)):
                full = os.path.join(fail_dir, entry)
                if os.path.isfile(full) and entry.lower().endswith((".png", ".jpg", ".jpeg")):
                    all_shots.append(full)
                    if not failure_shot:
                        failure_shot = full

    step_items.sort(key=lambda x: x[0])
    step_results: list[StepResult] = []
    for idx, (s_no, act, s_status, s_path) in enumerate(step_items, start=1):
        disp_no = s_no if s_no < 1000 else idx
        step_results.append(
            StepResult(
                step_no=disp_no,
                action_type=act,
                status=s_status,
                detail=os.path.basename(s_path),
                screenshot_path=s_path,
                raw_text=f"Captured screenshot ({os.path.basename(s_path)})",
            )
        )

    status = "FAIL" if failure_shot else "PASS"
    logs: list[str] = []
    log_path = os.path.join(tc_folder_path, "test_case.log")
    if os.path.exists(log_path):
        try:
            with open(log_path, "r", encoding="utf-8", errors="replace") as lf:
                logs = [ln.rstrip("\n") for ln in lf.readlines()]
            for ln in logs:
                if "FAILED on Step" in ln or "Completed: FAIL" in ln:
                    status = "FAIL"
                elif "STOPPED" in ln and status != "FAIL":
                    status = "STOPPED"
        except Exception:
            pass

    return TestCaseResult(
        test_case=tc_name,
        client="",
        status=status,
        error="See captured failure screenshot / log details." if status == "FAIL" else "",
        step_results=step_results,
        duration_seconds=0.0,
        screenshot_path=failure_shot,
        screenshots=all_shots,
        logs=logs,
        log_file_path=log_path if os.path.exists(log_path) else "",
    )


def build_testcase_docx_bytes(tc: TestCaseResult) -> bytes:
    """Builds a step-by-step Word (.docx) report with screenshots embedded under each step."""
    import datetime
    import io
    import os
    from docx import Document
    from docx.enum.table import WD_TABLE_ALIGNMENT
    from docx.oxml import OxmlElement, parse_xml
    from docx.oxml.ns import nsdecls, qn
    from docx.shared import Inches, Pt, RGBColor

    def _shade_cell(cell, fill_hex: str) -> None:
        shading = parse_xml(f'<w:shd {nsdecls("w")} w:fill="{fill_hex}"/>')
        cell._tc.get_or_add_tcPr().append(shading)

    def _set_cell_margins(cell, top=80, bottom=80, left=120, right=120) -> None:
        tcPr = cell._tc.get_or_add_tcPr()
        tcMar = OxmlElement("w:tcMar")
        for m, val in (("top", top), ("bottom", bottom), ("left", left), ("right", right)):
            node = OxmlElement(f"w:{m}")
            node.set(qn("w:w"), str(val))
            node.set(qn("w:type"), "dxa")
            tcMar.append(node)
        tcPr.append(tcMar)

    doc = Document()
    for section in doc.sections:
        section.top_margin = Inches(0.6)
        section.bottom_margin = Inches(0.6)
        section.left_margin = Inches(0.6)
        section.right_margin = Inches(0.6)

    normal = doc.styles["Normal"]
    normal.font.name = "Calibri"
    normal.font.size = Pt(10)

    # Header Title
    title_p = doc.add_paragraph()
    title_p.paragraph_format.space_after = Pt(2)
    t_run = title_p.add_run(str(tc.test_case))
    t_run.bold = True
    t_run.font.size = Pt(16)
    t_run.font.color.rgb = RGBColor(0x0F, 0x17, 0x2A)

    sub_p = doc.add_paragraph()
    sub_p.paragraph_format.space_after = Pt(10)
    s_run = sub_p.add_run(
        f"Test Case Evidence Report  |  Generated: {datetime.datetime.now().strftime('%Y-%m-%d %H:%M:%S')}"
    )
    s_run.font.size = Pt(9)
    s_run.font.color.rgb = RGBColor(0x64, 0x74, 0x8B)

    # Summary Strip
    st_lbl, st_fg, st_bg = _status_colors(tc.status)
    meta_tbl = doc.add_table(rows=2, cols=3)
    meta_tbl.alignment = WD_TABLE_ALIGNMENT.CENTER
    meta_tbl.style = "Table Grid"
    meta_headers = ["STATUS", "DURATION", "TOTAL STEPS"]
    dur_text = f"{tc.duration_seconds}s" if tc.duration_seconds else "—"
    meta_values = [st_lbl, dur_text, str(len(tc.step_results))]
    for idx in range(3):
        hc = meta_tbl.cell(0, idx)
        hc.text = ""
        hp = hc.paragraphs[0]
        hp.paragraph_format.space_after = Pt(0)
        hr = hp.add_run(meta_headers[idx])
        hr.bold = True
        hr.font.size = Pt(8)
        hr.font.color.rgb = RGBColor(0x47, 0x55, 0x69)
        _shade_cell(hc, "F1F5F9")
        _set_cell_margins(hc, 60, 60, 100, 100)

        vc = meta_tbl.cell(1, idx)
        vc.text = ""
        vp = vc.paragraphs[0]
        vp.paragraph_format.space_after = Pt(0)
        vr = vp.add_run(meta_values[idx])
        vr.bold = True
        vr.font.size = Pt(12)
        if idx == 0:
            vr.font.color.rgb = RGBColor.from_string(st_fg)
            _shade_cell(vc, st_bg)
        else:
            vr.font.color.rgb = RGBColor(0x0F, 0x17, 0x2A)
        _set_cell_margins(vc, 80, 80, 100, 100)

    # Error Box
    if tc.error:
        doc.add_paragraph().paragraph_format.space_after = Pt(4)
        err_tbl = doc.add_table(rows=1, cols=1)
        err_tbl.style = "Table Grid"
        ec = err_tbl.cell(0, 0)
        _shade_cell(ec, "FFE4E6")
        _set_cell_margins(ec, 80, 80, 120, 120)
        ep = ec.paragraphs[0]
        ep.paragraph_format.space_after = Pt(0)
        er1 = ep.add_run("Error Summary: ")
        er1.bold = True
        er1.font.color.rgb = RGBColor(0x9F, 0x12, 0x39)
        er2 = ep.add_run(str(tc.error))
        er2.font.color.rgb = RGBColor(0x88, 0x13, 0x37)

    # Quick Step Overview Table
    if tc.step_results:
        ov_h = doc.add_paragraph()
        ov_h.paragraph_format.space_before = Pt(12)
        ov_h.paragraph_format.space_after = Pt(4)
        ov_r = ov_h.add_run("Step Overview")
        ov_r.bold = True
        ov_r.font.size = Pt(12)
        ov_r.font.color.rgb = RGBColor(0x0F, 0x17, 0x2A)

        ov_tbl = doc.add_table(rows=1, cols=4)
        ov_tbl.style = "Table Grid"
        col_widths = [Inches(0.6), Inches(1.3), Inches(0.8), Inches(4.6)]
        for c_idx, h_txt in enumerate(["Step", "Action", "Status", "Description / Note"]):
            cell = ov_tbl.cell(0, c_idx)
            cell.width = col_widths[c_idx]
            _shade_cell(cell, "1E293B")
            _set_cell_margins(cell, 60, 60, 80, 80)
            p = cell.paragraphs[0]
            p.paragraph_format.space_after = Pt(0)
            r = p.add_run(h_txt)
            r.bold = True
            r.font.size = Pt(9)
            r.font.color.rgb = RGBColor(0xFF, 0xFF, 0xFF)

        for step in tc.step_results:
            row_cells = ov_tbl.add_row().cells
            s_lbl, s_fg, s_bg = _status_colors(step.status)
            desc = step.raw_text or step.target or step.detail or step.action_type
            vals = [str(step.step_no), str(step.action_type), s_lbl, str(desc)[:240]]
            for c_idx, val in enumerate(vals):
                cell = row_cells[c_idx]
                cell.width = col_widths[c_idx]
                _set_cell_margins(cell, 50, 50, 80, 80)
                if c_idx == 2:
                    _shade_cell(cell, s_bg)
                p = cell.paragraphs[0]
                p.paragraph_format.space_after = Pt(0)
                r = p.add_run(val)
                r.font.size = Pt(8.5)
                if c_idx == 2:
                    r.bold = True
                    r.font.color.rgb = RGBColor.from_string(s_fg)

    # Step-by-Step Evidence with Embedded Screenshots
    ev_h = doc.add_paragraph()
    ev_h.paragraph_format.space_before = Pt(14)
    ev_h.paragraph_format.space_after = Pt(4)
    ev_r = ev_h.add_run("Step-by-Step Screenshots & Details")
    ev_r.bold = True
    ev_r.font.size = Pt(13)
    ev_r.font.color.rgb = RGBColor(0x0F, 0x17, 0x2A)

    shown_paths: set[str] = set()
    for step in tc.step_results:
        s_lbl, s_fg, s_bg = _status_colors(step.status)
        step_hdr_tbl = doc.add_table(rows=1, cols=2)
        step_hdr_tbl.style = "Table Grid"
        left_c = step_hdr_tbl.cell(0, 0)
        right_c = step_hdr_tbl.cell(0, 1)
        left_c.width = Inches(6.1)
        right_c.width = Inches(1.2)
        _shade_cell(left_c, "EEF2FF")
        _shade_cell(right_c, s_bg)
        _set_cell_margins(left_c, 60, 60, 100, 100)
        _set_cell_margins(right_c, 60, 60, 80, 80)

        lp = left_c.paragraphs[0]
        lp.paragraph_format.space_after = Pt(0)
        lp.paragraph_format.keep_with_next = True
        lr = lp.add_run(f"Step {step.step_no}  —  {step.action_type}")
        lr.bold = True
        lr.font.size = Pt(10.5)
        lr.font.color.rgb = RGBColor(0x1E, 0x29, 0x3B)

        rp = right_c.paragraphs[0]
        rp.paragraph_format.space_after = Pt(0)
        rp.paragraph_format.keep_with_next = True
        rr = rp.add_run(s_lbl)
        rr.bold = True
        rr.font.size = Pt(9.5)
        rr.font.color.rgb = RGBColor.from_string(s_fg)

        desc_lines = []
        if step.raw_text:
            desc_lines.append(("Instruction", step.raw_text))
        elif step.target:
            desc_lines.append(("Target", step.target))
        if step.locator_tier_used:
            desc_lines.append(("Locator Tier", step.locator_tier_used))
        if step.detail:
            desc_lines.append(("Detail", step.detail))

        if desc_lines:
            dp = doc.add_paragraph()
            dp.paragraph_format.space_before = Pt(4)
            dp.paragraph_format.space_after = Pt(4)
            dp.paragraph_format.keep_with_next = True
            for i_ln, (k_lbl, v_txt) in enumerate(desc_lines):
                if i_ln > 0:
                    dp.add_run("\n")
                rk = dp.add_run(f"{k_lbl}: ")
                rk.bold = True
                rk.font.size = Pt(9)
                rk.font.color.rgb = RGBColor(0x33, 0x41, 0x55)
                rv = dp.add_run(str(v_txt))
                rv.font.size = Pt(9)
                rv.font.color.rgb = RGBColor(0x0F, 0x17, 0x2A)

        if step.screenshot_path and os.path.exists(step.screenshot_path):
            prepared = _prepare_report_image(step.screenshot_path, max_width=1280, max_height=820, quality=82)
            if prepared is not None:
                img_buf, w_px, h_px = prepared
                target_w_in = 7.1
                scale_h_in = target_w_in * (h_px / max(w_px, 1))
                if scale_h_in > 4.6:
                    scale_h_in = 4.6
                    target_w_in = scale_h_in * (w_px / max(h_px, 1))
                ip = doc.add_paragraph()
                ip.paragraph_format.space_before = Pt(2)
                ip.paragraph_format.space_after = Pt(10)
                ip.add_run().add_picture(img_buf, width=Inches(target_w_in))
                shown_paths.add(os.path.abspath(step.screenshot_path))
        else:
            np = doc.add_paragraph()
            np.paragraph_format.space_after = Pt(10)
            nr = np.add_run("No screenshot captured for this step.")
            nr.italic = True
            nr.font.size = Pt(8.5)
            nr.font.color.rgb = RGBColor(0x94, 0xA3, 0xB8)

    # Separate Failure Screenshot (if not already embedded above)
    if tc.screenshot_path and os.path.exists(tc.screenshot_path):
        if os.path.abspath(tc.screenshot_path) not in shown_paths:
            fh = doc.add_paragraph()
            fh.paragraph_format.space_before = Pt(8)
            fh.paragraph_format.space_after = Pt(4)
            fh.paragraph_format.keep_with_next = True
            fr = fh.add_run("Failure Screenshot")
            fr.bold = True
            fr.font.size = Pt(11)
            fr.font.color.rgb = RGBColor(0x9F, 0x12, 0x39)
            prepared = _prepare_report_image(tc.screenshot_path, max_width=1280, max_height=820, quality=82)
            if prepared is not None:
                img_buf, w_px, h_px = prepared
                target_w_in = 7.1
                scale_h_in = target_w_in * (h_px / max(w_px, 1))
                if scale_h_in > 4.6:
                    scale_h_in = 4.6
                    target_w_in = scale_h_in * (w_px / max(h_px, 1))
                ip = doc.add_paragraph()
                ip.add_run().add_picture(img_buf, width=Inches(target_w_in))

    out = io.BytesIO()
    doc.save(out)
    return out.getvalue()


def build_testcase_pdf_bytes(tc: TestCaseResult) -> bytes:
    """Builds a step-by-step PDF report with screenshots embedded directly under each step."""
    import datetime
    import io
    import os
    from xml.sax.saxutils import escape as xml_escape
    from reportlab.lib import colors
    from reportlab.lib.pagesizes import A4
    from reportlab.lib.styles import ParagraphStyle, getSampleStyleSheet
    from reportlab.lib.units import inch
    from reportlab.platypus import (
        Image as RLImage,
        KeepTogether,
        Paragraph,
        SimpleDocTemplate,
        Spacer,
        Table,
        TableStyle,
    )

    out = io.BytesIO()
    page_w, _page_h = A4
    margin = 0.5 * inch
    content_w = page_w - 2 * margin

    doc = SimpleDocTemplate(
        out,
        pagesize=A4,
        leftMargin=margin,
        rightMargin=margin,
        topMargin=margin,
        bottomMargin=margin,
        title=str(tc.test_case),
    )

    styles = getSampleStyleSheet()
    title_style = ParagraphStyle("TC_Title", parent=styles["Heading1"], fontSize=15, leading=19, textColor=colors.HexColor("#0F172A"), spaceAfter=2)
    sub_style = ParagraphStyle("TC_Sub", parent=styles["Normal"], fontSize=8.5, leading=11, textColor=colors.HexColor("#64748B"), spaceAfter=10)
    sec_style = ParagraphStyle("TC_Sec", parent=styles["Heading2"], fontSize=11.5, leading=15, textColor=colors.HexColor("#0F172A"), spaceBefore=10, spaceAfter=5)
    body_style = ParagraphStyle("TC_Body", parent=styles["Normal"], fontSize=8.5, leading=11.5, textColor=colors.HexColor("#1E293B"))
    small_style = ParagraphStyle("TC_Small", parent=styles["Normal"], fontSize=8, leading=10.5, textColor=colors.HexColor("#334155"))
    muted_style = ParagraphStyle("TC_Muted", parent=styles["Normal"], fontSize=8, leading=10, textColor=colors.HexColor("#94A3B8"))
    tbl_hdr_style = ParagraphStyle("TC_TH", parent=styles["Normal"], fontSize=8, leading=10, textColor=colors.white)

    story = []
    story.append(Paragraph(xml_escape(str(tc.test_case)), title_style))
    story.append(
        Paragraph(
            xml_escape(f"Test Case Evidence Report  |  Generated: {datetime.datetime.now().strftime('%Y-%m-%d %H:%M:%S')}"),
            sub_style,
        )
    )

    # Summary Strip
    st_lbl, st_fg, st_bg = _status_colors(tc.status)
    dur_text = f"{tc.duration_seconds}s" if tc.duration_seconds else "—"
    meta_tbl = Table(
        [
            [
                Paragraph("<b>STATUS</b>", small_style),
                Paragraph("<b>DURATION</b>", small_style),
                Paragraph("<b>TOTAL STEPS</b>", small_style),
            ],
            [
                Paragraph(f"<b><font color='#{st_fg}'>{xml_escape(st_lbl)}</font></b>", body_style),
                Paragraph(f"<b>{xml_escape(dur_text)}</b>", body_style),
                Paragraph(f"<b>{len(tc.step_results)}</b>", body_style),
            ],
        ],
        colWidths=[content_w / 3.0] * 3,
    )
    meta_tbl.setStyle(
        TableStyle(
            [
                ("BACKGROUND", (0, 0), (-1, 0), colors.HexColor("#F1F5F9")),
                ("BACKGROUND", (0, 1), (0, 1), colors.HexColor(f"#{st_bg}")),
                ("GRID", (0, 0), (-1, -1), 0.5, colors.HexColor("#CBD5E1")),
                ("LEFTPADDING", (0, 0), (-1, -1), 8),
                ("RIGHTPADDING", (0, 0), (-1, -1), 8),
                ("TOPPADDING", (0, 0), (-1, -1), 5),
                ("BOTTOMPADDING", (0, 0), (-1, -1), 5),
            ]
        )
    )
    story.append(meta_tbl)

    if tc.error:
        story.append(Spacer(1, 8))
        err_tbl = Table(
            [[Paragraph(f"<b><font color='#9F1239'>Error Summary:</font></b> {xml_escape(str(tc.error))}", small_style)]],
            colWidths=[content_w],
        )
        err_tbl.setStyle(
            TableStyle(
                [
                    ("BACKGROUND", (0, 0), (-1, -1), colors.HexColor("#FFE4E6")),
                    ("BOX", (0, 0), (-1, -1), 0.7, colors.HexColor("#FDA4AF")),
                    ("LEFTPADDING", (0, 0), (-1, -1), 8),
                    ("RIGHTPADDING", (0, 0), (-1, -1), 8),
                    ("TOPPADDING", (0, 0), (-1, -1), 6),
                    ("BOTTOMPADDING", (0, 0), (-1, -1), 6),
                ]
            )
        )
        story.append(err_tbl)

    # Quick Overview Table
    if tc.step_results:
        story.append(Paragraph("Step Overview", sec_style))
        ov_rows = [[
            Paragraph("<b>Step</b>", tbl_hdr_style),
            Paragraph("<b>Action</b>", tbl_hdr_style),
            Paragraph("<b>Status</b>", tbl_hdr_style),
            Paragraph("<b>Description / Note</b>", tbl_hdr_style),
        ]]
        ov_styles = [
            ("BACKGROUND", (0, 0), (-1, 0), colors.HexColor("#1E293B")),
            ("GRID", (0, 0), (-1, -1), 0.4, colors.HexColor("#CBD5E1")),
            ("VALIGN", (0, 0), (-1, -1), "TOP"),
            ("LEFTPADDING", (0, 0), (-1, -1), 5),
            ("RIGHTPADDING", (0, 0), (-1, -1), 5),
            ("TOPPADDING", (0, 0), (-1, -1), 4),
            ("BOTTOMPADDING", (0, 0), (-1, -1), 4),
        ]
        for r_idx, step in enumerate(tc.step_results, start=1):
            s_lbl, s_fg, s_bg = _status_colors(step.status)
            desc = step.raw_text or step.target or step.detail or step.action_type
            ov_rows.append([
                Paragraph(str(step.step_no), small_style),
                Paragraph(xml_escape(str(step.action_type)), small_style),
                Paragraph(f"<b><font color='#{s_fg}'>{xml_escape(s_lbl)}</font></b>", small_style),
                Paragraph(xml_escape(str(desc)[:240]), small_style),
            ])
            ov_styles.append(("BACKGROUND", (2, r_idx), (2, r_idx), colors.HexColor(f"#{s_bg}")))
        ov_tbl = Table(
            ov_rows,
            colWidths=[0.5 * inch, 1.25 * inch, 0.7 * inch, content_w - 2.45 * inch],
            repeatRows=1,
        )
        ov_tbl.setStyle(TableStyle(ov_styles))
        story.append(ov_tbl)

    # Step-by-Step Evidence Section
    story.append(Paragraph("Step-by-Step Screenshots &amp; Details", sec_style))
    shown_paths: set[str] = set()

    for step in tc.step_results:
        s_lbl, s_fg, s_bg = _status_colors(step.status)
        block = []

        hdr_tbl = Table(
            [[
                Paragraph(f"<b>Step {step.step_no}  —  {xml_escape(str(step.action_type))}</b>", body_style),
                Paragraph(f"<b><font color='#{s_fg}'>{xml_escape(s_lbl)}</font></b>", body_style),
            ]],
            colWidths=[content_w - 0.9 * inch, 0.9 * inch],
        )
        hdr_tbl.setStyle(
            TableStyle(
                [
                    ("BACKGROUND", (0, 0), (0, 0), colors.HexColor("#EEF2FF")),
                    ("BACKGROUND", (1, 0), (1, 0), colors.HexColor(f"#{s_bg}")),
                    ("BOX", (0, 0), (-1, -1), 0.5, colors.HexColor("#CBD5E1")),
                    ("INNERGRID", (0, 0), (-1, -1), 0.5, colors.HexColor("#CBD5E1")),
                    ("ALIGN", (1, 0), (1, 0), "CENTER"),
                    ("LEFTPADDING", (0, 0), (-1, -1), 7),
                    ("RIGHTPADDING", (0, 0), (-1, -1), 7),
                    ("TOPPADDING", (0, 0), (-1, -1), 4),
                    ("BOTTOMPADDING", (0, 0), (-1, -1), 4),
                ]
            )
        )
        block.append(hdr_tbl)

        detail_parts = []
        if step.raw_text:
            detail_parts.append(f"<b>Instruction:</b> {xml_escape(str(step.raw_text))}")
        elif step.target:
            detail_parts.append(f"<b>Target:</b> {xml_escape(str(step.target))}")
        if step.locator_tier_used:
            detail_parts.append(f"<b>Locator Tier:</b> {xml_escape(str(step.locator_tier_used))}")
        if step.detail:
            detail_parts.append(f"<b>Detail:</b> {xml_escape(str(step.detail))}")
        if detail_parts:
            block.append(Spacer(1, 3))
            block.append(Paragraph("<br/>".join(detail_parts), small_style))

        block.append(Spacer(1, 4))
        if step.screenshot_path and os.path.exists(step.screenshot_path):
            prepared = _prepare_report_image(step.screenshot_path, max_width=1280, max_height=820, quality=82)
            if prepared is not None:
                img_buf, w_px, h_px = prepared
                draw_w = content_w
                draw_h = draw_w * (h_px / max(w_px, 1))
                max_draw_h = 3.9 * inch
                if draw_h > max_draw_h:
                    draw_h = max_draw_h
                    draw_w = draw_h * (w_px / max(h_px, 1))
                rl_img = RLImage(img_buf, width=draw_w, height=draw_h)
                img_frame = Table([[rl_img]], colWidths=[content_w])
                img_frame.setStyle(
                    TableStyle(
                        [
                            ("BOX", (0, 0), (-1, -1), 0.5, colors.HexColor("#CBD5E1")),
                            ("ALIGN", (0, 0), (-1, -1), "CENTER"),
                            ("LEFTPADDING", (0, 0), (-1, -1), 2),
                            ("RIGHTPADDING", (0, 0), (-1, -1), 2),
                            ("TOPPADDING", (0, 0), (-1, -1), 2),
                            ("BOTTOMPADDING", (0, 0), (-1, -1), 2),
                        ]
                    )
                )
                block.append(img_frame)
                shown_paths.add(os.path.abspath(step.screenshot_path))
        else:
            block.append(Paragraph("<i>No screenshot captured for this step.</i>", muted_style))

        block.append(Spacer(1, 12))
        story.append(KeepTogether(block))

    # Separate Failure Screenshot
    if tc.screenshot_path and os.path.exists(tc.screenshot_path):
        if os.path.abspath(tc.screenshot_path) not in shown_paths:
            prepared = _prepare_report_image(tc.screenshot_path, max_width=1280, max_height=820, quality=82)
            if prepared is not None:
                img_buf, w_px, h_px = prepared
                draw_w = content_w
                draw_h = draw_w * (h_px / max(w_px, 1))
                max_draw_h = 4.0 * inch
                if draw_h > max_draw_h:
                    draw_h = max_draw_h
                    draw_w = draw_h * (w_px / max(h_px, 1))
                f_block = [
                    Paragraph("<b><font color='#9F1239'>Failure Screenshot</font></b>", body_style),
                    Spacer(1, 4),
                    RLImage(img_buf, width=draw_w, height=draw_h),
                ]
                story.append(KeepTogether(f_block))

    doc.build(story)
    return out.getvalue()


def build_testcase_excel_bytes(tc: TestCaseResult) -> bytes:
    """Builds a single-test-case Excel (.xlsx) report with proportional embedded screenshots."""
    import io
    import os
    from openpyxl.drawing.image import Image as XLImage
    from openpyxl.styles import Alignment, Border, Side

    wb = openpyxl.Workbook()
    ws = wb.active
    ws.title = "Test Case Report"

    thin = Side(style="thin", color="CBD5E1")
    border = Border(left=thin, right=thin, top=thin, bottom=thin)

    # Summary Block
    ws.merge_cells("A1:G1")
    ws["A1"] = str(tc.test_case)
    ws["A1"].font = Font(bold=True, size=14, color="0F172A")
    ws.row_dimensions[1].height = 24

    st_lbl, st_fg, st_bg = _status_colors(tc.status)
    ws["A2"] = "Status"
    ws["A2"].font = Font(bold=True)
    ws["B2"] = st_lbl
    ws["B2"].font = Font(bold=True, color=st_fg)
    ws["B2"].fill = PatternFill(start_color=st_bg, end_color=st_bg, fill_type="solid")
    ws["C2"] = "Duration (s)"
    ws["C2"].font = Font(bold=True)
    ws["D2"] = tc.duration_seconds if tc.duration_seconds else 0
    ws["E2"] = "Steps"
    ws["E2"].font = Font(bold=True)
    ws["F2"] = len(tc.step_results)

    row_start = 4
    if tc.error:
        ws["A3"] = "Error"
        ws["A3"].font = Font(bold=True, color="9F1239")
        ws.merge_cells("B3:G3")
        ws["B3"] = str(tc.error)
        ws["B3"].fill = PatternFill(start_color="FFE4E6", end_color="FFE4E6", fill_type="solid")
        ws["B3"].font = Font(color="881337")
        ws.row_dimensions[3].height = 24

    headers = ["Step No", "Action", "Instruction / Target", "Status", "Locator Tier", "Detail / Error", "Screenshot"]
    for c_idx, h in enumerate(headers, start=1):
        cell = ws.cell(row=row_start, column=c_idx, value=h)
        cell.font = Font(bold=True, color="FFFFFF")
        cell.fill = PatternFill(start_color="1E293B", end_color="1E293B", fill_type="solid")
        cell.alignment = Alignment(horizontal="center", vertical="center")
        cell.border = border
    ws.row_dimensions[row_start].height = 22

    r = row_start + 1
    shown_paths: set[str] = set()
    for step in tc.step_results:
        s_lbl, s_fg, s_bg = _status_colors(step.status)
        desc = step.raw_text or step.target or step.action_type
        row_vals = [step.step_no, step.action_type, desc, s_lbl, step.locator_tier_used, step.detail, ""]
        for c_idx, val in enumerate(row_vals, start=1):
            cell = ws.cell(row=r, column=c_idx, value=val)
            cell.border = border
            cell.alignment = Alignment(vertical="top", wrap_text=True)
            if c_idx == 4:
                cell.fill = PatternFill(start_color=s_bg, end_color=s_bg, fill_type="solid")
                cell.font = Font(bold=True, color=s_fg)
                cell.alignment = Alignment(horizontal="center", vertical="center")

        if step.screenshot_path and os.path.exists(step.screenshot_path):
            prepared = _prepare_report_image(step.screenshot_path, max_width=480, max_height=300, quality=80)
            if prepared is not None:
                img_buf, w_px, h_px = prepared
                disp_w = 290
                disp_h = int(disp_w * (h_px / max(w_px, 1)))
                if disp_h > 190:
                    disp_h = 190
                    disp_w = int(disp_h * (w_px / max(h_px, 1)))
                try:
                    xl_img = XLImage(img_buf)
                    xl_img.width = disp_w
                    xl_img.height = disp_h
                    ws.add_image(xl_img, f"G{r}")
                    ws.row_dimensions[r].height = max(30, int(disp_h * 0.78) + 8)
                    shown_paths.add(os.path.abspath(step.screenshot_path))
                except Exception:
                    ws.cell(row=r, column=7, value="[Image Error]")
        else:
            ws.row_dimensions[r].height = 24
        r += 1

    # Failure screenshot row if separate
    if tc.screenshot_path and os.path.exists(tc.screenshot_path) and os.path.abspath(tc.screenshot_path) not in shown_paths:
        ws.cell(row=r, column=1, value="FAIL").font = Font(bold=True, color="9F1239")
        ws.cell(row=r, column=2, value="FAILURE SHOT").font = Font(bold=True, color="9F1239")
        ws.cell(row=r, column=3, value=str(tc.error or "Failure screenshot"))
        for c_idx in range(1, 8):
            ws.cell(row=r, column=c_idx).border = border
        prepared = _prepare_report_image(tc.screenshot_path, max_width=480, max_height=300, quality=80)
        if prepared is not None:
            img_buf, w_px, h_px = prepared
            disp_w = 290
            disp_h = int(disp_w * (h_px / max(w_px, 1)))
            if disp_h > 190:
                disp_h = 190
                disp_w = int(disp_h * (w_px / max(h_px, 1)))
            try:
                xl_img = XLImage(img_buf)
                xl_img.width = disp_w
                xl_img.height = disp_h
                ws.add_image(xl_img, f"G{r}")
                ws.row_dimensions[r].height = max(30, int(disp_h * 0.78) + 8)
            except Exception:
                pass

    for col, width in zip("ABCDEFG", [9, 18, 36, 11, 18, 36, 44]):
        ws.column_dimensions[col].width = width

    out = io.BytesIO()
    wb.save(out)
    return out.getvalue()
