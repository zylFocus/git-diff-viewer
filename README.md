# branch-diff-viewer (`bdv`)

轻量、零依赖的本地 Git 分支差异查看工具。仅使用 Node.js 内置模块与原生单页 HTML，无需安装任何 npm 运行时依赖，支持通过 `npx` 一行命令启动。

## 环境要求

- Node.js >= 18
- Git

## 快速使用

### 方式一：`npx` 直接运行（推荐）

在任意 Git 仓库（或其子目录）下运行：

```bash
npx branch-diff-viewer
```

默认自动识别当前终端所在目录（如果在 Git 仓库内会自动加载，如果在仓库子目录内会自动预填子目录筛选；如果不在 Git 仓库内则自动恢复上次打开的仓库）。

### 方式二：全局安装

```bash
npm install -g branch-diff-viewer
```

安装后在任意位置使用 `bdv` 或 `branch-diff-viewer`：

```bash
bdv
bdv ./src/components
bdv /path/to/repo main feat/demo -p 4000
bdv --no-open
```

### 方式三：不发 npm，直接从 Git 仓库运行

```bash
npx git+https://github.com/zylFocus/git-diff-viewer.git
```

## CLI 参数

```
Usage:
  branch-diff-viewer [repoOrFolderPath] [baseBranch] [targetBranch] [options]
  bdv [repoOrFolderPath] [baseBranch] [targetBranch] [options]

Options:
  -p, --port <port>   指定监听端口 (默认: 3456，占用时自动切换空闲端口)
  -o, --open          启动后自动打开浏览器 (默认开启)
      --no-open       仅启动服务，不自动打开浏览器
  -v, --version       查看版本号
  -h, --help          查看帮助信息
```

## 核心功能

- **任意文件夹浏览**：支持直接粘贴路径、弹窗浏览本地目录（自动标出 Git 仓库）
- **子目录逐级选择**：面包屑逐级下拉筛选仓库内任意子目录，自动统计并置顶含变更文件的目录
- **含工作区更改**：勾选「含工作区」后同步包含已暂存、未暂存更改与未追踪新文件
- **分支 / Tag / 任意 Commit ID 对比**：自动加载本地分支、远程分支与 Tag，支持输入或搜索选择任意 Commit ID 对比，并支持一键互换（Swap）
- **双对比模式**：`base...target`（Merge-base 三点 diff）与 `base..target`（两点直接对比）
- **Diff 阅读器**：Unified / Split 双视图、行内词级差异高亮、忽略空白（`-w`）、可调上下文行数、提交记录列表、复制路径与 Raw Diff
- **localStorage 缓存**：自动记住最近打开的仓库、按仓库记住最近查看的子目录以及上次对比现场
- **深浅主题 & 快捷键**：支持深色/浅色切换，`j` / `k` 切换文件，`/` 搜索文件

## 发布到 npm / 私有源

```bash
# 查看发布包内容
npm pack --dry-run

# 发布到 npm（或私有源加 --registry=...）
npm publish
```
