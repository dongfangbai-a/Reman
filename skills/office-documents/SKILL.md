---
name: office-documents
description: 创建、读取和编辑 Word / Excel 文档，检查版式，并读取、编辑或处理 PDF。用户要求处理本地文档、生成交付物或检查文档时使用。
---

# 处理 Office 和 PDF 文档

## OfficeCLI

Word / Excel 优先使用本机安装的 `officecli` 命令行，不使用 OfficeCLI MCP，除非用户明确要求。开始前先确认：

```bash
officecli --version
```

- 没有安装时先征得用户同意，然后安装可选组件 OfficeCLI，官方地址：https://github.com/iOfficeAI/OfficeCLI。
- OfficeCLI 装在用户目录时，沙箱里的 shell 可能找不到它；如果沙箱里检查失败，改用 `outside_sandbox=true` 再检查，不要因此自行安装。
- 不要自行运行 `curl | bash`、`npm install -g`、`officecli install` 或修改 PATH；安装、升级和注册 MCP 都要用户明确确认。
- 已安装时读取对应官方技能，不要凭记忆猜命令或属性：

```bash
officecli load_skill
officecli load_skill word
officecli load_skill excel
```

官方的命令说明、编辑方法、QA 和交付标准以 `load_skill` 和 `help` 为准，不要另写一套。

## 注意事项

- 修改原始文档前先复制到新文件；不要覆盖原文件或已有输出，除非用户明确要求。
- 重复、同质的批量修改使用 `batch`；复杂结构操作按官方建议逐步执行并检查，不要把两者混成机械流程。
- 需要视觉检查时使用 OfficeCLI 生成截图，再用 `view_image` 查看；不要只看文字提取结果。
- 不直接改原始 OOXML；不要使用 `raw-set`、`add-part`、`raw`，除非用户明确要求高级编辑。
- 不处理宏、外部图片、外部工作簿、DDE、OLE 等不可信内容；需要时先让用户提供安全副本。

## PDF

- `read_pdf` 和 `pdf_edit` 属于 `custom:pdf`；没有启用时告诉用户在成员设置里启用，不要改用其他方式读取 PDF。
- 读取 PDF 文字和页面图：`custom:pdf` 的 `read_pdf` 工具。
- 合并、拆分、提取、旋转、水印、图片章、元数据和表单填写：`pdf_edit` 工具。填写表单前先用 `pdf_edit` 的 `list_fields` 操作查看字段名和可选项。
- 修改 PDF 正文优先回到 DOCX 源文件，由用户或已有的转换工具重新导出 PDF；`pdf_edit` 不负责 docx→PDF，也不承诺任意版面下的正文重排。
