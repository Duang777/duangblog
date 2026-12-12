import type { LingoTerm } from "./types";

/** Linux 专栏 · 终端与 PTY domain pack. */
export const LINUX_TTY_LINGO: LingoTerm[] = [
  {
    id: "pseudo-terminal",
    title: "Pseudoterminal",
    subtitle: "伪终端 / PTY",
    definition:
      "内核提供的一对相互连接的字符设备，用来让软件扮演终端。主端（master）由终端模拟器、sshd、tmux、script 或 Agent harness 持有：向主端写入的字节相当于键盘输入，从主端读出的字节相当于屏幕上要显示的内容。从端（slave，Linux 上是 /dev/pts/N）交给 shell 等程序，对它们来说与真实终端没有区别。\n\n主从两端之间仍然经过 line discipline，所以回显、行编辑、Ctrl-C 转成 SIGINT 等终端行为都会照常发生。现代 Linux 通过打开 /dev/ptmx 获得一个新的主端，再用 grantpt、unlockpt、ptsname 找到对应的从端。",
    aliases: ["PTY", "pty", "伪终端", "pseudoterminal", "pseudo-terminal", "/dev/ptmx"],
    source: {
      label: "Wikipedia: Pseudoterminal",
      url: "https://en.wikipedia.org/wiki/Pseudoterminal",
    },
  },
  {
    id: "line-discipline",
    title: "Line discipline",
    subtitle: "行规程",
    definition:
      "Linux tty 子系统中位于终端设备驱动和读写进程之间的一层，默认实现叫 N_TTY。它负责回显、规范模式下的行缓冲与行编辑（退格、删整行、Ctrl-D 表示文件结束）、换行符转换（例如输出时把 \\n 变成 \\r\\n），以及把 Ctrl-C、Ctrl-\\、Ctrl-Z 这类控制字符转换成发给前台进程组的信号。\n\n这一层的行为由 termios 参数控制，stty 命令就是在读写这些参数。",
    aliases: ["line discipline", "Line discipline", "行规程", "N_TTY"],
    source: {
      label: "Wikipedia: Line discipline",
      url: "https://en.wikipedia.org/wiki/Line_discipline",
    },
  },
  {
    id: "termios",
    title: "termios",
    subtitle: "终端属性接口",
    definition:
      "POSIX 定义的终端参数结构体和配套函数（tcgetattr、tcsetattr 等）。它按输入、输出、控制、本地四组标志描述 line discipline 的行为，例如 ICANON（规范模式）、ECHO（回显）、ISIG（控制字符产生信号）、ONLCR（输出时 \\n 转 \\r\\n），另外还有一组控制字符，例如 VINTR 默认是 Ctrl-C。\n\nstty -a 打印的就是当前终端的 termios 设置；vim、less、readline 进入原始模式，本质上是调用 tcsetattr 关掉其中一部分标志。",
    aliases: ["termios", "tcsetattr", "tcgetattr", "stty"],
    source: {
      label: "man7: termios(3)",
      url: "https://man7.org/linux/man-pages/man3/termios.3.html",
    },
  },
  {
    id: "canonical-mode",
    title: "Canonical mode",
    subtitle: "规范模式 / 原始模式",
    definition:
      "termios 中 ICANON 打开时的终端输入方式：line discipline 先把输入攒成一行，支持退格和删行等编辑，直到收到换行或 EOF 才让 read 返回。Linux 上一行最多 4096 个字符（含换行），超出部分会被截断。\n\n关闭 ICANON（通常同时关闭 ECHO、ISIG 等）就是常说的原始模式（raw mode）或非规范模式：每个字节立即交给程序，由程序自己决定如何回显和编辑。vim、less、bash 的 readline 都工作在这种模式下。",
    aliases: ["规范模式", "canonical mode", "原始模式", "raw mode", "非规范模式"],
  },
  {
    id: "controlling-terminal",
    title: "Controlling terminal",
    subtitle: "控制终端",
    definition:
      "与一个会话绑定的终端。会话首进程打开一个尚未被占用的终端（或调用 TIOCSCTTY）后，这个终端就成为该会话的控制终端。内核据此决定把键盘产生的信号发给谁：Ctrl-C 等控制字符产生的信号发给它的前台进程组；终端挂断时，SIGHUP 发给控制进程。\n\n后台进程组读控制终端会收到 SIGTTIN；在设置了 TOSTOP 的情况下写控制终端会收到 SIGTTOU。sudo、ssh 等程序读取密码时会直接打开 /dev/tty，也就是当前进程的控制终端，而不是读标准输入。",
    aliases: ["控制终端", "controlling terminal", "/dev/tty", "TIOCSCTTY"],
    source: {
      label: "man7: credentials(7)",
      url: "https://man7.org/linux/man-pages/man7/credentials.7.html",
    },
  },
  {
    id: "job-control",
    title: "Job control",
    subtitle: "作业控制",
    definition:
      "shell 利用进程组和控制终端实现的前后台管理：每个作业是一个进程组，同一时刻只有一个进程组位于终端前台（由 tcsetpgrp 设置）。前台作业接收键盘信号；Ctrl-Z 让前台作业停止；bg、fg 把作业切到后台或前台；后台作业试图读终端时会被 SIGTTIN 停住。\n\n交互式 bash 默认开启作业控制；bash -c 这类非交互 shell 默认关闭，所有子进程留在 shell 自己的进程组里。",
    aliases: ["作业控制", "job control", "SIGTTIN", "SIGTTOU", "tcsetpgrp"],
    source: {
      label: "Wikipedia: Job control (Unix)",
      url: "https://en.wikipedia.org/wiki/Job_control_(Unix)",
    },
  },
  {
    id: "isatty",
    title: "isatty",
    subtitle: "判断文件描述符是否连着终端",
    definition:
      "C 库函数 isatty(fd)：当 fd 指向终端设备（包括 PTY 从端）时返回 1，否则返回 0。大量命令行程序用它决定输出风格：连着终端时输出颜色、进度条、分页器和交互提示，并对 stdout 做行缓冲；连着管道或文件时输出纯文本，并改成全缓冲。\n\n因此同一条命令在终端里和在 Agent harness 的管道里运行，看到的输出往往不同。Python 的 os.isatty、Go 的 golang.org/x/term.IsTerminal 是同一个判断。",
    aliases: ["isatty", "os.isatty", "IsTerminal"],
    source: {
      label: "man7: isatty(3)",
      url: "https://man7.org/linux/man-pages/man3/isatty.3.html",
    },
  },
  {
    id: "ansi-escape",
    title: "ANSI escape sequence",
    subtitle: "ANSI 转义序列",
    definition:
      "以 ESC（0x1b）开头、由终端解释而不显示的控制序列。最常见的是 CSI 序列（ESC [ 开头），例如 ESC[1;31m 设置红色粗体、ESC[0m 复位、ESC[K 清除到行尾、ESC[?2004h 开启 bracketed paste；另一类是 OSC 序列（ESC ] 开头），用来设置窗口标题、超链接或 shell integration 标记。\n\n这些字节对人来说是颜色和光标移动，对按字节读取输出的程序来说是噪声。规范由 ECMA-48 定义，xterm 的 ctlseqs 文档是实际兼容性的常用参考。",
    aliases: ["ANSI 转义序列", "ANSI escape", "转义序列", "CSI 序列", "SGR"],
    source: {
      label: "Wikipedia: ANSI escape code",
      url: "https://en.wikipedia.org/wiki/ANSI_escape_code",
    },
  },
  {
    id: "sigwinch",
    title: "SIGWINCH",
    subtitle: "窗口大小变化信号",
    definition:
      "终端窗口大小改变时发给前台进程组的信号。终端的行数和列数保存在内核里，由 PTY 主端一侧通过 ioctl(TIOCSWINSZ) 设置，程序通过 ioctl(TIOCGWINSZ) 或 stty size 读取。设置值发生变化时，内核向前台进程组发送 SIGWINCH，vim、less、readline 收到后重新排版。\n\n如果持有主端的一方从未设置窗口大小，从端读到的就是 0 行 0 列，很多程序会退回到 80 列的默认宽度。",
    aliases: ["SIGWINCH", "TIOCSWINSZ", "TIOCGWINSZ", "窗口大小"],
    source: {
      label: "man7: ioctl_tty(2)",
      url: "https://man7.org/linux/man-pages/man2/ioctl_tty.2.html",
    },
  },
  {
    id: "osc-133",
    title: "OSC 133",
    subtitle: "Shell integration 语义标记",
    definition:
      "一组由 FinalTerm 提出、后被 iTerm2、WezTerm、VS Code、Windows Terminal 等终端采用的 OSC 转义序列，用来在输出流中标出提示符开始（A）、命令输入开始（B）、命令输出开始（C）和命令结束（D，可附带退出码）。shell 通过 PS1、PROMPT_COMMAND 或 precmd 钩子输出这些标记，终端据此知道每条命令的边界。\n\n对持有 PTY 主端的程序来说，它提供了一种比匹配提示符更可靠的命令结束判断方式，但前提是 shell 配置了这些钩子。",
    aliases: ["OSC 133", "shell integration", "semantic prompts"],
    source: {
      label: "freedesktop: Semantic Prompts proposal",
      url: "https://gitlab.freedesktop.org/Per_Bothner/specifications/-/blob/master/proposals/semantic-prompts.md",
    },
  },
  {
    id: "shell-env-snapshot",
    title: "Shell snapshot",
    subtitle: "shell 环境快照",
    definition:
      "Agent harness 在非持久 shell 模型下保存 shell 状态的做法：在某个 shell 中执行一段采集脚本，把当前目录、导出的环境变量、函数（declare -f）、别名（alias -p）、shell 选项（set -o、shopt -p）等写成一个可以 source 的脚本；之后每条命令在新进程里启动时先 source 这个脚本，从而在进程不连续的前提下恢复大部分状态。\n\n它无法恢复的是进程本身的状态：后台作业、打开的文件描述符、未导出的进程内变量、正在运行的交互程序。",
    aliases: ["环境快照", "shell 快照", "shell snapshot"],
  },
];
