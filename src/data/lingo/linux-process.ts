import type { LingoTerm } from "./types";

/** Linux 专栏 · 进程、文件描述符、信号与缓冲 domain pack. */
export const LINUX_PROCESS_LINGO: LingoTerm[] = [
  {
    id: "fork-exec",
    title: "fork / exec",
    subtitle: "Unix 创建新程序的两步",
    definition:
      "Unix 启动一个新程序分两步：fork（Linux 上实际走 clone）复制出一个子进程，子进程继承父进程的内存映像、文件描述符表和信号处置；随后子进程调用 execve，用新程序替换自己的代码和数据，但保留 PID 和大部分已打开的文件描述符。\n\n两步之间的空隙正是重定向、管道接线、setsid、prctl 这些设置发生的地方，shell 和各种 harness 都依赖这个空隙。",
    aliases: ["fork/exec", "fork 与 exec", "execve", "fork()"],
    source: {
      label: "man7: fork(2)",
      url: "https://man7.org/linux/man-pages/man2/fork.2.html",
    },
  },
  {
    id: "file-descriptor",
    title: "File Descriptor",
    subtitle: "文件描述符",
    definition:
      "进程用来引用已打开文件的一个小整数，是进程级文件描述符表的下标。它指向内核里的打开文件描述（open file description），后者再指向文件、管道、套接字或终端。\n\n约定 0、1、2 分别是标准输入、标准输出和标准错误。fork 时整张表被复制，execve 时默认保留（设置了 O_CLOEXEC 的除外），这就是子进程能继承重定向结果的原因。",
    aliases: ["文件描述符", "File Descriptor", "file descriptor", "fd 表"],
    source: {
      label: "Wikipedia: File descriptor",
      url: "https://en.wikipedia.org/wiki/File_descriptor",
    },
  },
  {
    id: "dup2",
    title: "dup2",
    subtitle: "复制文件描述符到指定编号",
    definition:
      "dup2(oldfd, newfd) 让 newfd 指向与 oldfd 相同的打开文件描述，必要时先关闭 newfd。shell 的 > 和 | 本质上就是在 fork 之后、execve 之前，用 dup2（或 dup3）把文件或管道端点放到 0、1、2 号位置。",
    aliases: ["dup2", "dup3"],
    source: {
      label: "man7: dup(2)",
      url: "https://man7.org/linux/man-pages/man2/dup.2.html",
    },
  },
  {
    id: "unix-signal",
    title: "Signal",
    subtitle: "Unix 信号",
    definition:
      "内核递送给进程的异步通知，每种信号有编号和默认动作（终止、终止并转储、忽略、停止、继续）。进程可以为大多数信号安装处理函数或选择忽略，但 SIGKILL 和 SIGSTOP 既不能捕获也不能忽略。\n\n常见的有：SIGINT（终端 Ctrl-C）、SIGTERM（礼貌地请求退出）、SIGKILL（强制终止）、SIGHUP（控制终端挂断）、SIGCHLD（子进程状态变化）、SIGPIPE（向没有读端的管道写入）。",
    aliases: ["信号", "Unix 信号", "Signal", "SIGKILL", "SIGCHLD", "SIGINT"],
    source: {
      label: "man7: signal(7)",
      url: "https://man7.org/linux/man-pages/man7/signal.7.html",
    },
  },
  {
    id: "zombie-process",
    title: "Zombie Process",
    subtitle: "僵尸进程",
    definition:
      "已经退出、但父进程还没有调用 wait 系列函数取走退出状态的进程。它不再占用内存和 CPU，只在进程表里留一个条目，ps 显示状态 Z 和 <defunct>。父进程 wait 之后条目才被回收。大量僵尸会耗尽 PID。",
    aliases: ["僵尸进程", "Zombie Process", "zombie process", "defunct"],
    source: {
      label: "Wikipedia: Zombie process",
      url: "https://en.wikipedia.org/wiki/Zombie_process",
    },
  },
  {
    id: "orphan-process",
    title: "Orphan Process",
    subtitle: "孤儿进程",
    definition:
      "父进程先于自己退出的进程。内核会把它重新挂到最近的 subreaper 祖先下，没有 subreaper 时挂到当前 PID namespace 的 1 号进程下，由新父进程负责回收。孤儿进程会继续运行，不会因为父进程退出而自动结束。",
    aliases: ["孤儿进程", "Orphan Process", "orphan process"],
    source: {
      label: "Wikipedia: Orphan process",
      url: "https://en.wikipedia.org/wiki/Orphan_process",
    },
  },
  {
    id: "child-subreaper",
    title: "Child Subreaper",
    subtitle: "子孙收割者",
    definition:
      "Linux 3.4 引入的进程属性，通过 prctl(PR_SET_CHILD_SUBREAPER, 1) 设置。设置后，这个进程的后代一旦成为孤儿，会被重新挂到它下面，而不是挂到 1 号进程下。容器 init、systemd 的用户实例和需要追踪整棵进程树的监管程序常用它。",
    aliases: ["subreaper", "PR_SET_CHILD_SUBREAPER", "子孙收割者"],
    source: {
      label: "man7: PR_SET_CHILD_SUBREAPER",
      url: "https://man7.org/linux/man-pages/man2/PR_SET_CHILD_SUBREAPER.2const.html",
    },
  },
  {
    id: "process-group",
    title: "Process Group",
    subtitle: "进程组",
    definition:
      "一组进程的集合，用进程组 ID（PGID）标识，通常等于组长进程的 PID。子进程默认继承父进程的进程组。kill 的 pid 参数取负值，或者调用 killpg，可以把信号发给整组进程；shell 的作业控制和终端的 Ctrl-C 也以进程组为单位。\n\n进程可以用 setpgid 或 setsid 离开原来的组，所以进程组只能覆盖愿意待在组里的后代。",
    aliases: ["进程组", "Process Group", "process group", "PGID", "killpg"],
    source: {
      label: "Wikipedia: Process group",
      url: "https://en.wikipedia.org/wiki/Process_group",
    },
  },
  {
    id: "setsid",
    title: "setsid",
    subtitle: "新建会话",
    definition:
      "调用进程如果不是进程组组长，setsid 会创建一个新会话和一个新进程组，调用者同时成为两者的首进程，并且失去控制终端。守护进程化、让子命令脱离终端信号，都用这个调用；同名命令行工具 setsid(1) 是它的包装。",
    aliases: ["setsid", "setsid(2)", "会话首进程"],
    source: {
      label: "man7: setsid(2)",
      url: "https://man7.org/linux/man-pages/man2/setsid.2.html",
    },
  },
  {
    id: "pidfd",
    title: "pidfd",
    subtitle: "进程文件描述符",
    definition:
      "指向某个进程的文件描述符，由 pidfd_open 或 clone 的 CLONE_PIDFD 得到。与数字 PID 不同，pidfd 始终指向同一个进程，不会因为 PID 被回收复用而误伤别的进程；可以用 pidfd_send_signal 发信号，也可以放进 poll 等待它退出。Linux 6.9 起还支持用组长的 pidfd 向整个进程组发信号。",
    aliases: ["pidfd", "pidfd_open", "pidfd_send_signal"],
    source: {
      label: "man7: pidfd_open(2)",
      url: "https://man7.org/linux/man-pages/man2/pidfd_open.2.html",
    },
  },
  {
    id: "stdio-buffering",
    title: "stdio Buffering",
    subtitle: "标准 I/O 缓冲",
    definition:
      "C 标准库在用户态为 FILE 流维护的缓冲区，有三种模式：无缓冲、行缓冲（遇到换行就刷出）和全缓冲（缓冲区满才刷出）。glibc 的规则是：stdout 指向终端时行缓冲，指向管道或文件时全缓冲；stderr 默认无缓冲。\n\n这层缓冲在内核之外，进程被 SIGKILL 杀掉时，还没刷出的数据直接丢失。Python 等运行时有自己的等价实现，行为相同。",
    aliases: ["行缓冲", "全缓冲", "stdio 缓冲", "stdio buffering", "setvbuf"],
    source: {
      label: "man7: setvbuf(3)",
      url: "https://man7.org/linux/man-pages/man3/setvbuf.3.html",
    },
  },
  {
    id: "pipe-buffer",
    title: "Pipe Capacity",
    subtitle: "管道容量",
    definition:
      "匿名管道在内核里有一块有限的缓冲区。Linux 2.6.11 起默认容量是 65536 字节（16 个页），可以用 fcntl(F_SETPIPE_SZ) 调整。写端写满后，阻塞写会一直挂起，直到读端读走数据；读端全部关闭后再写，写方收到 SIGPIPE 或 EPIPE。",
    aliases: ["管道容量", "Pipe Capacity", "pipe capacity", "F_GETPIPE_SZ", "SIGPIPE"],
    source: {
      label: "man7: pipe(7)",
      url: "https://man7.org/linux/man-pages/man7/pipe.7.html",
    },
  },
];
