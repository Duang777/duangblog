---
author: Duang
pubDatetime: 2026-12-12T18:01:00+08:00
title: Linux 学习笔记（一）：进程、文件描述符与缓冲，Agent 执行命令时到底发生了什么
featured: false
draft: false
tags:
  - Linux
description: Agent 跑 npm run dev 超时后端口还被占着，跑 Python 脚本三分钟没有一行输出。这两类问题的根子都在 fork 与 exec 之间：进程树怎么长、文件描述符怎么接、信号发给谁、缓冲在哪一层。本文把这些机制逐个拆开，并在 Debian 12 容器里逐个复现。
---

> <strong>系列总览（共 4 篇）</strong>
> ① 进程、文件描述符与缓冲（本篇）　② 终端与 PTY（下一篇）　③ 本地沙箱：bwrap 与 socat　④ 容器、微虚拟机与排障

> 实验环境：macOS 上的 OrbStack，容器镜像为 Debian 12（12.15），内核 `7.2.12-orbstack`，aarch64。工具通过 `apt install strace procps psmisc lsof iproute2 python3 gcc` 安装。文中贴出的输出均来自这台机器的真实运行，只做了裁剪，PID 等数值在你的机器上会不同。

## 开篇：两个很常见的现象

用过 Coding Agent 的人，大多见过下面两个现象。

第一个现象是端口残留。Agent 为了验证改动，执行了 `npm run dev`。这条命令不会自己结束，于是两分钟后 harness 判定超时，把它中断，并告诉模型命令超时。模型随后修改代码，再次执行 `npm run dev`，这一次得到的是 `EADDRINUSE: address already in use :::3000`。模型并不知道上一次的 dev server 还活着，于是开始改端口、改配置，甚至去 `kill` 一个它猜出来的 PID，事情越弄越乱。

第二个现象是输出消失。Agent 执行一个 Python 训练脚本，脚本每秒打印一行进度。然而在 harness 的界面上，三分钟里没有出现任何一行输出，模型据此判断脚本卡住了，于是中断它，重新执行，结果仍然一样。更糟的情况是，脚本已经打印了几百行，中断之后这些输出却一行也没有留下。

这两个现象表面上毫不相干，一个关于进程清理，一个关于输出。然而它们背后是同一个结构性原因：模型只能输出一句要执行什么，真正启动进程、接管输入输出、在超时后清场的，是外面那层 harness，而 harness 做的每一件事，都对应着 Linux 进程模型里的一个具体机制。

本文只证明一句话：

<strong>Agent 执行一条命令，本质上是 harness 在 fork 与 exec 之间替命令接好三根管道、划好一个进程边界，然后从管道里读输出，最后按这个边界收尸。端口残留是边界划错了，输出消失是管道另一头的缓冲没有刷出来。</strong>

下面先给出全景图，再逐个拆开每一个环节。

## 一、全景：一条命令在 Linux 上长成什么样

当 harness 执行 `bash -c "npm run dev"` 时，Linux 上大致会形成下面这样一棵进程树，以及一组连接它们的文件描述符。

```mermaid
flowchart TB
  H["harness 进程<br/>（Claude Code / Codex 等）"]
  S["bash -c 'npm run dev'<br/>新会话、新进程组的组长"]
  N["node npm-cli.js<br/>子进程"]
  V["node vite.js<br/>孙进程，监听 :3000"]
  E["esbuild --service<br/>曾孙进程"]
  H -- "fork + exec" --> S
  S -- "fork + exec" --> N
  N -- "fork + exec" --> V
  V -- "fork + exec" --> E
  P1[["管道 A：stdout"]]
  P2[["管道 B：stderr"]]
  D0[("/dev/null：stdin")]
  D0 -. "fd 0" .-> S
  S -. "fd 1" .-> P1
  S -. "fd 2" .-> P2
  P1 -. "读端" .-> H
  P2 -. "读端" .-> H
```

这张图里有三条线索，后文会依次展开。

1. <strong>进程树</strong>：harness 只直接创建了 `bash` 这一个进程，后面的 `node`、`vite`、`esbuild` 都是 `bash` 的后代。harness 手里只有 `bash` 的 PID。
2. <strong>文件描述符</strong>：`bash` 的 0、1、2 号描述符是 harness 在启动前接好的，后代通过继承拿到同样的描述符，所以 `vite` 的输出最终也流进了 harness 读的那根管道。
3. <strong>进程边界</strong>：要想超时后把这整棵树清理干净，harness 必须事先给它划一个边界。进程组、会话、cgroup 是三种不同粒度的边界。

## 二、fork、exec 与 wait：进程是怎么长出来的

### 2.1 两步走的设计

Unix 启动一个新程序，并不是一个调用完成的，而是分成 fork 和 exec 两步。

具体来说，fork（在 Linux 上实际走的是 `clone` 系统调用）把当前进程复制一份，得到一个子进程。子进程继承父进程的内存映像、文件描述符表、当前目录、环境变量、信号处置和进程组。随后子进程调用 `execve`，用新程序替换自己的代码段和数据段。替换之后，PID 不变，大部分已打开的文件描述符也不变，变的只是这个进程运行的程序。

这种设计看起来绕远，但它留下了一个非常有用的空隙：在 fork 之后、exec 之前，子进程运行的仍然是父进程的代码，父进程可以在这里为子进程做任何准备，例如重定向文件描述符、切换目录、调整进程组、设置资源限制、安装 seccomp 过滤器。shell 的 `>` 和 `|`，以及 harness 对命令的所有约束，几乎都是在这个空隙里完成的。

父进程得到子进程之后，还要负责另一件事：等待它结束，并取走它的退出状态。这就是 `wait` 系列调用（`wait`、`waitpid`、`wait4`、`waitid`）的作用。后文讲僵尸进程时会看到，如果父进程不做这件事，会发生什么。

参考：[fork(2)](https://man7.org/linux/man-pages/man2/fork.2.html)、[execve(2)](https://man7.org/linux/man-pages/man2/execve.2.html)、[wait(2)](https://man7.org/linux/man-pages/man2/wait.2.html)。

### 2.2 用 strace 看 shell 怎么执行一条管道命令

理解 fork 与 exec 最直接的办法，是看一个真实的 shell 怎么执行一条带管道和重定向的命令。下面用 `strace` 跟踪 `bash -c "echo hello | tr a-z A-Z > /tmp/out.txt"`，只保留和进程、管道、描述符相关的调用：

```bash
strace -f -e trace=pipe2,clone,execve,dup3,openat,wait4 -e signal=none \
  -o /tmp/s.txt bash -c "echo hello | tr a-z A-Z > /tmp/out.txt"
```

输出经过裁剪后如下（第一列是 PID）：

```text
9   execve("/usr/bin/bash", ["bash", "-c", "echo hello | tr a-z A-Z > /tmp/o"...]) = 0
9   pipe2([3, 4], 0)                  = 0
9   clone(... flags=CLONE_CHILD_CLEARTID|CLONE_CHILD_SETTID|SIGCHLD ...) = 10
9   clone(... flags=CLONE_CHILD_CLEARTID|CLONE_CHILD_SETTID|SIGCHLD ...) = 11
9   wait4(-1,  <unfinished ...>
11  dup3(3, 0, 0)                     = 0
10  dup3(4, 1, 0)                     = 1
11  openat(AT_FDCWD, "/tmp/out.txt", O_WRONLY|O_CREAT|O_TRUNC, 0666) = 3
11  dup3(3, 1, 0)                     = 1
11  execve("/usr/bin/tr", ["tr", "a-z", "A-Z"], ...)
10  +++ exited with 0 +++
11  +++ exited with 0 +++
9   wait4(-1, 0xffffe5922520, WNOHANG, NULL) = -1 ECHILD (No child processes)
9   +++ exited with 0 +++
```

这十几行把整个机制展示得非常完整，可以逐行对照：

1. PID 9 是 bash。它先用 `pipe2` 创建一根管道，内核返回两个描述符：3 是读端，4 是写端。
2. bash 两次 `clone`，得到 PID 10 和 PID 11 两个子进程。两个子进程都继承了 3 和 4。
3. PID 10 负责 `echo`。它执行 `dup3(4, 1)`，把管道写端放到 1 号位置，也就是标准输出。`echo` 是 bash 内建命令，所以 PID 10 不需要 `execve`，直接在 bash 的代码里输出后退出。
4. PID 11 负责 `tr`。它先执行 `dup3(3, 0)`，把管道读端放到 0 号位置；再 `openat` 打开 `/tmp/out.txt`，得到描述符 3，然后 `dup3(3, 1)` 把文件放到 1 号位置。这一步就是 `> /tmp/out.txt`。最后 `execve` 换成 `/usr/bin/tr`。
5. `tr` 从 0 号描述符读、往 1 号描述符写，它完全不知道 0 号是一根管道、1 号是一个文件。
6. bash 在 `wait4` 上等两个子进程结束，回收它们的退出状态，然后自己退出。

这里最值得注意的是第 5 点。`tr` 的代码里没有任何关于管道和文件的逻辑，它只认 0、1、2 这三个编号。<strong>程序只认编号，编号指向什么，由启动它的人在 exec 之前决定。</strong>这正是 harness 能够接管任意命令输入输出的根本原因。

<details class="marginalia" open>
  <summary></summary>
  <div class="marginalia-body">
    strace 输出里那些 close(3)、close(4) 也很关键。忘了关管道写端，读端就永远等不到 EOF，这是自己写 harness 时最常见的挂死原因之一。
  </div>
</details>

### 2.3 bash -c 不一定会多出一层进程

harness 几乎总是通过 `bash -c "<命令>"` 或 `sh -c "<命令>"` 来执行模型给出的字符串，因为模型写出的命令常常包含管道、重定向和 `&&`。这里有一个容易被忽略的细节：当 `-c` 后面只有一条简单命令时，bash 会省掉一次 fork，直接用 `execve` 把自己替换成那条命令。下面在容器里对比两种写法：

```bash
bash -c "sleep 30" &               # 只有一条简单命令
bash -c "sleep 30; echo done" &    # 后面还有别的命令要执行
```

```text
    PID    PPID CMD
      6       1 sleep 30
---
      9       1 bash -c sleep 30; echo done
     11       9 sleep 30
```

第一种写法里，PID 6 直接就是 `sleep`，进程树上没有 bash 这一层。第二种写法里，bash 还要在 `sleep` 结束后执行 `echo`，不能把自己替换掉，于是保留为 PID 9，`sleep` 成了它的子进程 PID 11。

这个优化对 harness 有两个直接影响。其一，harness 记录的那个 PID，有时是 shell，有时就是命令本身，取决于模型写出的字符串长什么样。其二，信号的送达对象随之改变：对 PID 发 SIGTERM，在第一种情况下直接落到 `sleep` 上，在第二种情况下只落到 bash 上，而 bash 在等待前台子进程时并不会把 SIGTERM 转发给它。harness 的清理逻辑如果依赖于“杀掉这个 PID 就等于杀掉命令”，它的行为就会因为模型多写了一个分号而改变。这也是下文要把清理目标从单个 PID 换成一个进程边界的原因之一。

### 2.4 用 /proc 观察一个进程

Linux 把每个进程的运行时信息暴露在 `/proc/<pid>/` 下，这是排查进程问题最基本的入口。下面启动一个带重定向的 `sleep`，然后读它的 `/proc` 条目：

```bash
sleep 100 > /tmp/log.txt 2>&1 < /dev/null & P=$!
ls -l /proc/$P/fd
grep -E "^(Name|State|PPid|Tgid)" /proc/$P/status
```

```text
0 -> /dev/null
1 -> /tmp/log.txt
2 -> /tmp/log.txt
Name:	sleep
State:	S (sleeping)
Tgid:	6
PPid:	1
```

`/proc/<pid>/fd/` 下的每个符号链接对应一个打开的描述符，链接目标就是它指向的东西。`2>&1` 的效果在这里一目了然：1 和 2 指向同一个文件。如果描述符指向管道，链接目标会显示成 `pipe:[inode]`。下面启动一条 `sleep 100 | sleep 100`，再看两端：

```text
pid 13: /dev/null pipe:[35505]
pid 14: pipe:[35505] pipe:[29447]
```

前一个 `sleep` 的 1 号和后一个 `sleep` 的 0 号指向同一个 inode `35505`，这就是同一根管道的两端。后一个 `sleep` 的 1 号指向另一根管道 `29447`，那是外层 shell 接给它的标准输出。在排查 Agent 执行的命令为什么卡住时，第一步往往就是看它的 `/proc/<pid>/fd`：它在读什么，在写什么，另一端是谁。

## 三、文件描述符：harness 怎么接管 stdin、stdout 和 stderr

### 3.1 三张表

要讲清楚文件描述符，需要区分内核里的三层结构。

1. <strong>进程级文件描述符表</strong>：每个进程一张，下标就是我们熟悉的 0、1、2、3 这些整数，每一项指向一个打开文件描述。
2. <strong>系统级打开文件表</strong>：每一项是一个打开文件描述（open file description），记录文件偏移量、打开模式（只读、只写、追加）和状态标志。
3. <strong>inode 或管道、套接字对象</strong>：真正的文件或内核对象。

fork 时复制的是第一层，复制出来的表项指向同一个打开文件描述。这意味着父子进程共享同一个文件偏移量：父进程写了 100 字节，子进程接着写，会从第 100 字节开始，而不是覆盖。`dup2(old, new)` 做的事情也是在第一层操作，它让 `new` 号表项指向 `old` 号表项所指向的那个打开文件描述。

### 3.2 harness 的三个选择

在 fork 与 exec 之间，harness 必须为子进程的 0、1、2 号描述符各做一个选择。

<strong>标准输入。</strong>Agent 执行的命令几乎从来不需要交互输入，所以最稳妥的做法是接到 `/dev/null`。如果让子进程继承 harness 的标准输入，或者给它一根永远没人写的管道，那么任何一个试图读标准输入的程序都会永远等下去。Codex 在启动 shell 工具命令时就明确这样做，并在源码注释里给出了一个真实的例子：ripgrep 在某些情况下会尝试从标准输入读取，如果标准输入是一根打开的管道，它会一直挂起。

```rust
// openai/codex: codex-rs/core/src/spawn.rs（2026-12 main 分支，节选）
StdioPolicy::RedirectForShellTool => {
    // Do not create a file descriptor for stdin because otherwise some
    // commands may hang forever waiting for input. For example, ripgrep has
    // a heuristic where it may try to read from stdin ...
    cmd.stdin(Stdio::null());
    cmd.stdout(Stdio::piped()).stderr(Stdio::piped());
}
```

<strong>标准输出和标准错误。</strong>这里有三种常见接法，各有代价。

- <strong>两根独立管道</strong>：harness 能分别拿到 stdout 和 stderr，可以区别对待。代价是必须同时读两根管道，否则会死锁，第八节会专门复现这个问题。
- <strong>合并到一根管道（等价于 `2>&1`）</strong>：只需要读一根管道，不会因为读的顺序出错而死锁。代价是两路输出的交错顺序取决于各自的缓冲行为，stderr 的错误信息可能出现在 stdout 的进度行中间。
- <strong>写到文件</strong>：子进程直接写文件，harness 另外去读文件。这样完全不存在管道写满的问题，输出也不会因为 harness 读得慢而阻塞子进程。Claude Code 的官方文档描述的就是这一类做法：命令运行时，输出被流式写入一个工作文件，超过 5 GB 的命令会被终止；命令结束后，harness 再从文件里读回结果，默认内联约 30000 个字符，超出部分以文件路径加预览的形式交给模型（见 [Claude Code tools reference: Output limits](https://code.claude.com/docs/en/tools-reference#output-limits)）。

我认为这三种接法没有绝对的优劣，取舍取决于 harness 要不要实时流式展示输出、要不要区分两路输出、能不能承受磁盘占用。然而无论选择哪一种，有一条规则不能违背：harness 必须保证管道的读端始终有人在读，否则子进程会被一根写满的管道卡住。

### 3.3 描述符泄漏与 O_CLOEXEC

fork 复制的是整张描述符表，而 exec 默认保留所有描述符。这意味着，harness 自己打开的日志文件、网络连接、数据库句柄，如果没有特殊标记，都会被泄漏给它执行的每一条命令。

泄漏的后果不只是资源浪费。最典型的问题是管道 EOF 失效：一根管道只有在所有写端都关闭之后，读端才会读到 EOF。如果 harness 创建了一根管道给子进程 A 用，而这根管道的写端又被泄漏给了同时运行的子进程 B，那么即使 A 已经退出，harness 也永远等不到 EOF，因为 B 还持有写端。

解决办法是给所有不打算传给子进程的描述符设置 `O_CLOEXEC`（或者 `FD_CLOEXEC`），这样它们会在 exec 时被内核自动关闭。现代语言的标准库通常默认这样做，Python 从 3.4 起新建的描述符默认不可继承（[PEP 446](https://peps.python.org/pep-0446/)），Go 和 Rust 的标准库也默认设置 `O_CLOEXEC`。但是通过 C 扩展、第三方库或者旧接口打开的描述符，仍然可能漏网。Codex 在 macOS 上还额外调用了一个 `close_inherited_fds_except`，在 exec 前主动关闭意外继承的描述符，就是在处理这一类问题。

## 四、信号：内核怎么通知一个进程

### 4.1 信号是什么

信号（signal）是内核递送给进程的异步通知。每种信号有一个编号和一个默认动作，默认动作是终止、终止并生成核心转储、忽略、停止或继续之一。进程可以为大多数信号安装自己的处理函数，也可以选择忽略；然而 SIGKILL 和 SIGSTOP 是例外，它们既不能捕获，也不能忽略。

和 harness 关系最密切的几个信号如下：

| 信号 | 编号 | 默认动作 | 在 Agent 场景里的含义 |
|------|------|----------|------------------------|
| SIGINT | 2 | 终止 | 终端按 Ctrl-C 时发给前台进程组。Python 会把它转成 `KeyboardInterrupt` 异常 |
| SIGTERM | 15 | 终止 | 礼貌地请求退出，进程可以捕获它做清理。`kill` 和 `timeout` 默认发它 |
| SIGKILL | 9 | 终止 | 强制终止，不能捕获，进程没有机会做任何清理 |
| SIGHUP | 1 | 终止 | 控制终端挂断时发给会话。第二篇讲终端时会细讲 |
| SIGCHLD | 17 | 忽略 | 子进程退出、停止或继续时发给父进程 |
| SIGPIPE | 13 | 终止 | 向一根读端已全部关闭的管道写入时发给写方 |

参考：[signal(7)](https://man7.org/linux/man-pages/man7/signal.7.html)。编号在 x86 和 ARM 上一致，个别架构（如 MIPS、SPARC）不同。

### 4.2 退出码怎么编码信号

进程被信号杀死时，它没有机会调用 `exit`，所以没有常规意义上的退出码。`wait` 返回的状态里会记录是哪个信号杀死了它。shell 把这种情况约定编码为 `128 + 信号编号`，于是被 SIGKILL 杀死的进程退出码显示为 137，被 SIGTERM 杀死显示为 143，被 SIGPIPE 杀死显示为 141。

下面这个例子可以直接验证 SIGPIPE：

```bash
yes | head -1; echo ${PIPESTATUS[@]}
```

```text
y
141 0
```

`head` 读到一行就退出了，管道的读端随之关闭。`yes` 的下一次写入触发 SIGPIPE，按默认动作终止，退出码 141。这本来是 Unix 管道设计里非常优雅的一点：下游不要了，上游自动停下，不需要任何额外协议。然而在 Agent 场景里，它带来一个副作用：harness 如果只截取输出的前 N 行就关闭管道，前面的命令会以 141 退出，模型可能会把这个非零退出码误读成命令失败。

### 4.3 被忽略的信号会穿过 exec

信号处置在 fork 和 exec 时的继承规则并不对称。fork 时，子进程继承父进程全部的信号处置。exec 时，安装了处理函数的信号会被重置为默认动作，因为处理函数的代码随旧程序一起被替换掉了；然而被设置为忽略（SIG_IGN）的信号，会原样保留到新程序里。

这条规则会让 harness 的实现语言悄悄影响它所执行的命令。Python 解释器启动时会把 SIGPIPE 设为忽略，以便把管道断开转换成 `BrokenPipeError` 异常。`subprocess` 默认用 `restore_signals=True` 在 exec 前把它恢复为默认动作，但如果关掉这个选项，子进程就会继承一个被忽略的 SIGPIPE：

```text
restore_signals=False: 'y\n1 0\n' 'yes: standard output: Broken pipe\n'
默认 restore_signals=True: 'y\n141 0\n' ''
```

同样是 `yes | head -1`，继承了 SIG_IGN 的 `yes` 不再被信号静默终止，而是在 `write` 上收到 `EPIPE` 错误，往 stderr 打印一条报错并以退出码 1 结束。对模型而言，前者是一个可以忽略的 141，后者却是一条看起来像真实故障的错误信息。用其他语言实现 harness 时也要检查同一件事：进程启动时忽略了哪些信号，在 exec 子进程之前有没有恢复。`/proc/<pid>/status` 中的 `SigIgn` 字段以位图形式列出当前被忽略的信号，可以直接核对。

### 4.4 SIGCHLD 与 wait

子进程退出时，内核会给父进程发 SIGCHLD。它的默认动作是忽略，所以即使父进程什么也不做，也不会被它打扰。但它的真正作用是提醒父进程：有子进程的状态变了，该调用 `wait` 去取了。事件驱动的 harness（例如基于 tokio、Node.js 或 asyncio 的实现）通常就是通过监听 SIGCHLD，或者通过 pidfd 的可读事件，来得知子进程结束的。

## 五、僵尸、孤儿与 subreaper

### 5.1 僵尸进程

进程退出后，内核会释放它的内存、关闭它的描述符，但会在进程表里留下一个很小的条目，保存它的 PID 和退出状态，等父进程来取。在父进程调用 `wait` 之前，这个条目就是一个僵尸进程（zombie process）。

下面的 Python 程序让子进程立刻退出，父进程故意等半秒再 `waitpid`：

```python
import os, time, subprocess
pid = os.fork()
if pid == 0:
    os._exit(7)          # 子进程立刻退出
time.sleep(0.5)          # 父进程故意不 wait
print(subprocess.run(["ps","-o","pid,ppid,stat,cmd","-p",f"{os.getpid()},{pid}"],
                     capture_output=True, text=True).stdout)
_, status = os.waitpid(pid, 0)
print("waitpid 之后 exit code =", os.waitstatus_to_exitcode(status))
```

```text
    PID    PPID STAT CMD
      6       1 S    python3 /lab/zombie.py
      7       6 Z    [python3] <defunct>

waitpid 之后 exit code = 7
```

在这半秒里，子进程 7 的状态是 `Z`，名字后面带着 `<defunct>`。父进程调用 `waitpid` 取走退出码 7 之后，这个条目就消失了。

僵尸本身不占 CPU 和内存，单个僵尸无害。然而它占着一个 PID，而 PID 是有上限的（`/proc/sys/kernel/pid_max`，在 cgroup 里还可能受 `pids.max` 限制）。一个长期运行的 harness 如果启动了成千上万条命令却忘了 `wait`，最终会因为 PID 耗尽而无法再创建任何进程。

### 5.2 孤儿进程

和僵尸相反，孤儿进程（orphan process）是父进程先退出、自己还在运行的进程。内核不会因为父进程退出就杀掉子进程，而是给它找一个新父亲：默认是当前 PID namespace 里的 1 号进程。

这一点是理解端口残留问题的关键。很多人默认认为父进程死了，子进程会跟着死，这个直觉在终端里常常看起来成立，原因是终端关闭时会给整个会话发 SIGHUP（第二篇会讲），而不是因为父子关系本身。在没有终端的 harness 里，这个直觉完全不成立。

### 5.3 PID 1 的特殊责任

1 号进程要收养整个系统的孤儿，因此它有一项额外的责任：必须持续地 `wait`，回收这些孤儿退出后留下的僵尸。systemd、tini、dumb-init 这些 init 程序都会做这件事。

在容器里，这件事经常出问题。如果容器的 1 号进程是一个普通应用（例如直接 `CMD ["python", "app.py"]`），它不知道自己要承担 init 的责任，孤儿退出后留下的僵尸就会一直堆积。此外，内核对 1 号进程有一条特殊规则：它没有显式安装处理函数的信号，即使是 SIGTERM，也会被忽略。这就是为什么有些容器 `docker stop` 要等满 10 秒才被 SIGKILL 强杀。第四篇讲容器时会再回到这个问题。

### 5.4 subreaper：把孤儿留在自己名下

如果 harness 希望它启动的整棵进程树，无论中间哪一层退出，都留在自己的视线范围内，可以使用 Linux 3.4 引入的 subreaper 机制：

```python
import ctypes, os, subprocess, time
PR_SET_CHILD_SUBREAPER = 36
libc = ctypes.CDLL(None, use_errno=True)
libc.prctl(PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0)
print("harness pid =", os.getpid())
# 子进程起一个孙进程后立刻退出，孙进程成为孤儿
subprocess.run(["sh", "-c", "sleep 30 & echo grandchild=$!"])
time.sleep(0.3)
print(subprocess.run(["ps","-o","pid,ppid,stat,cmd","-C","sleep"],
                     capture_output=True, text=True).stdout)
```

设置了 subreaper 之后，`sh` 退出，孙进程 `sleep` 被重新挂到 harness 名下：

```text
grandchild=12
harness pid = 10
    PID    PPID STAT CMD
     12      10 S    sleep 30
```

作为对照，不设置 subreaper 时，同样的命令留下的孤儿被挂到了 1 号进程下：

```text
grandchild=15
    PID    PPID STAT CMD
     15       1 S    sleep 30
```

subreaper 解决的是看得见的问题：孤儿仍然是 harness 的后代，harness 可以枚举它们，并负责回收它们的僵尸。但它本身并不负责杀死它们。真正的清理，需要下一节的进程边界。

参考：[PR_SET_CHILD_SUBREAPER](https://man7.org/linux/man-pages/man2/PR_SET_CHILD_SUBREAPER.2const.html)。

<aside class="duang-whisper" aria-label="Duang">
  <div class="duang-whisper-jar-row">
    <img
      class="duang-whisper-jar"
      src="/images/childlike-sketch-process-tree.png"
      alt=""
      width="88"
      height="88"
      loading="lazy"
      decoding="async"
    />
    <span class="duang-whisper-jar-note">进程树瓶</span>
  </div>
  <p class="duang-whisper-body">父进程没了，孩子不会跟着走，只会换个人认领。</p>
  <p class="duang-whisper-sign">Duang</p>
</aside>

## 六、进程组、会话与整树清理

### 6.1 三层嵌套的分组

Linux 在 PID 之上还有两层分组。

- <strong>进程组（process group）</strong>：用 PGID 标识，通常等于组长的 PID。子进程默认继承父进程的进程组。`kill(-pgid, sig)` 或 `killpg(pgid, sig)` 可以把信号一次发给组里所有进程。终端的作业控制就是以进程组为单位的：Ctrl-C 发给前台进程组，`fg` 和 `bg` 切换的也是进程组。
- <strong>会话（session）</strong>：用 SID 标识，由若干个进程组组成。一个会话最多关联一个控制终端。调用 `setsid` 会创建新会话和新进程组，调用者成为两者的首进程，并且失去控制终端。

`ps -o pid,ppid,pgid,sid` 可以同时看到这几层关系。第一节那棵进程树，在容器里用 `sleep` 模拟后是这样的：

```text
    PID    PPID    PGID     SID STAT CMD
      6       1       1       1 S    bash -c sleep 100 & bash -c "sleep 200 & wait" & ...
      7       6       1       1 S    sleep 100
      8       6       1       1 S    bash -c sleep 200 & wait
     10       8       1       1 S    sleep 200
pstree(6)-+-bash(8)---sleep(10)
          `-sleep(7)
```

所有进程的 PGID 和 SID 都是 1，因为它们都继承自容器的 1 号进程，没有人创建新的组。这正是 harness 需要避免的状态：如果命令和 harness 在同一个进程组里，harness 就无法只杀命令而不杀自己。

### 6.2 只杀直接子进程为什么不够

下面复现开篇的端口残留问题。`sh -c '... & wait'` 模拟 `npm run dev` 这种包装进程，它在后台启动一个监听 8000 端口的 HTTP 服务，然后等待它：

```bash
sh -c 'python3 -m http.server 8000 >/dev/null 2>&1 & wait' &
WRAP=$!
sleep 1
kill -TERM $WRAP     # 模拟 harness 超时后只杀它直接创建的进程
```

杀之前：

```text
    PID    PPID    PGID     SID STAT CMD
      7       1       1       1 S    /bin/bash /lab/tree.sh
      8       7       1       1 S    sh -c python3 -m http.server 8000 >/dev/null 2>&1 & wait
     10       8       1       1 S    python3 -m http.server 8000
LISTEN 0  5  0.0.0.0:8000  0.0.0.0:*  users:(("python3",pid=10,fd=3))
```

`kill -TERM 8` 之后：

```text
    PID    PPID    PGID     SID STAT CMD
      7       1       1       1 S    /bin/bash /lab/tree.sh
     10       1       1       1 S    python3 -m http.server 8000
LISTEN 0  5  0.0.0.0:8000  0.0.0.0:*  users:(("python3",pid=10,fd=3))
```

包装进程 8 退出了，HTTP 服务 10 的 PPID 从 8 变成了 1，成为孤儿，并且仍然监听着 8000 端口。下一次执行同样的命令，就会得到 `address already in use`。

真实的 `npm run dev` 比这个例子还多两层：npm 先启动一个 shell 去执行 `package.json` 里的脚本，脚本再启动 vite，vite 再启动 esbuild 的服务进程。harness 手里只有最顶上那个进程的 PID，杀掉它，下面三层都会变成孤儿。

### 6.3 用进程组划边界

解决办法是在 fork 与 exec 之间，让命令进入一个新的进程组（`setpgid(0, 0)`）或新的会话（`setsid()`），这样命令和它所有默认继承进程组的后代就被圈在一起，超时后用 `kill(-pgid)` 一次清掉：

```bash
setsid sh -c 'python3 -m http.server 8000 >/dev/null 2>&1 & wait' &
sleep 1
PG=$(ps -o pgid= -C python3 | tr -d " ")
kill -TERM -- -$PG
```

```text
--- 杀之前，server 所在进程组 PGID=7
    PID    PPID    PGID     SID STAT CMD
      6       1       1       1 S    /bin/bash /lab/group.sh
      7       6       7       7 Ss   sh -c python3 -m http.server 8000 >/dev/null 2>&1 & wait
      9       7       7       7 S    python3 -m http.server 8000
--- kill -TERM -- -7（杀整个进程组）
    PID    PPID    PGID     SID STAT CMD
      6       1       1       1 S    /bin/bash /lab/group.sh
8000 端口已释放
```

`setsid` 之后，`sh` 的 PID、PGID、SID 都是 7，它的后代 `python3` 继承了 PGID 7。`kill -TERM -- -7` 中的负号表示目标是进程组而不是进程，两个进程同时收到 SIGTERM 并退出，端口随之释放。

Codex 的 shell 工具正是这样做的。在 `pre_exec` 里，也就是 fork 之后、exec 之前，它调用 `setsid` 让命令脱离终端并成为新进程组的组长；超时之后，它对整个进程组发 SIGKILL：

```rust
// openai/codex: codex-rs/utils/pty/src/process_group.rs（节选）
pub fn detach_from_tty() -> io::Result<()> {
    let result = unsafe { libc::setsid() };
    if result == -1 {
        let err = io::Error::last_os_error();
        if err.raw_os_error() == Some(libc::EPERM) {
            return set_process_group();   // 已经是组长时退而求其次 setpgid(0, 0)
        }
        return Err(err);
    }
    Ok(())
}

pub fn kill_process_group_by_pid(pid: u32) -> io::Result<()> {
    let pgid = unsafe { libc::getpgid(pid as libc::pid_t) };
    // ...
    let result = unsafe { libc::killpg(pgid, libc::SIGKILL) };
    // ...
}
```

Codex 的测试里有一条用例名字就叫 `kill_child_process_group_kills_grandchildren_on_timeout`，执行的命令是 `bash -c "sleep 60 & echo $!; sleep 60"`，验证的正是超时后孙进程也被清理。

### 6.4 进程组的边界会被打穿

然而，进程组并不是一个牢固的边界。任何后代进程都可以自己调用 `setsid` 或 `setpgid` 离开原来的组，一旦离开，`kill(-pgid)` 就够不着它了。这种行为并不罕见：守护进程化的程序、某些开发服务器、以及任何显式调用 `setsid` 的脚本都会这样做。

下面让孙进程自己再 `setsid` 一次：

```bash
setsid sh -c 'setsid python3 -m http.server 8000 >/dev/null 2>&1 & sleep 300' &
```

```text
    PID    PPID    PGID     SID STAT CMD
      7       6       7       7 Ss   sh -c setsid python3 -m http.server 8000 ... & sleep 300
      9       7       9       9 Ss   python3 -m http.server 8000
     10       7       7       7 S    sleep 300
--- kill -TERM -- -7
    PID    PPID    PGID     SID STAT CMD
      9       1       9       9 Ss   python3 -m http.server 8000
LISTEN 0  5  0.0.0.0:8000  0.0.0.0:*  users:(("python3",pid=9,fd=3))
```

`python3` 的 PGID 是 9，不在组 7 里。杀掉组 7 之后，它照样活着，照样占着端口。

### 6.5 cgroup：进程逃不出去的边界

要得到一个后代无法主动逃出的边界，需要使用 cgroup。cgroup 的成员关系同样会被子进程继承，但和进程组不同，普通进程不能自己把自己移出 cgroup，除非它有权限写别的 cgroup 的 `cgroup.procs`。cgroup v2 从 Linux 5.14 起提供了 `cgroup.kill` 接口，向它写入 1，内核会对 cgroup 及其所有子 cgroup 中的每个进程发送 SIGKILL。

同样是那条会逃逸的命令，放进一个新 cgroup 里执行：

```bash
mkdir /sys/fs/cgroup/agent-job
sh -c 'echo $$ > /sys/fs/cgroup/agent-job/cgroup.procs;
       exec setsid sh -c "setsid python3 -m http.server 8000 >/dev/null 2>&1 & sleep 300"' &
sleep 1
cat /sys/fs/cgroup/agent-job/cgroup.procs
echo 1 > /sys/fs/cgroup/agent-job/cgroup.kill
```

```text
--- cgroup.procs:
8
10
11
    PID    PPID    PGID     SID STAT CMD
      8       6       8       8 Ss   sh -c setsid python3 -m http.server 8000 ... & sleep 300
     10       8      10      10 Ss   python3 -m http.server 8000
     11       8       8       8 S    sleep 300
--- echo 1 > cgroup.kill
--- cgroup.procs:
8000 端口已释放
```

三个进程分属两个不同的进程组和会话，但都在 `agent-job` 这个 cgroup 里。一次写入，全部清空。这个实验需要容器以 `--privileged --cgroupns=private` 启动，才能在容器内创建 cgroup。systemd 的 `systemd-run --scope` 和 `systemctl stop` 就是用这种方式保证一个服务的所有进程被一起清理的。第四篇会更完整地讲 cgroup 的层级、资源限制和 OOM。

参考：[Linux kernel cgroup v2 文档](https://docs.kernel.org/admin-guide/cgroup-v2.html)。

<details class="marginalia interview" open>
  <summary></summary>
  <div class="marginalia-body">
    三种边界的强弱：进程组能被后代 setsid 打穿；会话同理；cgroup 只能由有权限的进程迁出。要求清得干净就用 cgroup，要求简单可移植就用进程组。
  </div>
</details>

### 6.6 两阶段终止：先礼后兵

划好边界之后，还有一个问题：发什么信号。

直接发 SIGKILL 最可靠，但进程没有任何清理机会：临时文件留在磁盘上，子进程没有被通知，缓冲区里的输出直接丢失（第七节会复现最后一点）。只发 SIGTERM 则不可靠，进程可以捕获它，然后拖延或者干脆不退出。

通行的做法是两阶段终止：先给整个边界发 SIGTERM，给一个宽限期；宽限期内全部退出就结束，否则再发 SIGKILL。下面的例子里，进程捕获 SIGTERM 后假装清理需要 10 秒，宽限期设为 2 秒：

```bash
setsid bash -c 'trap "echo got TERM, cleaning; sleep 10" TERM;
                while true; do sleep 0.1; done' &
kill -TERM -- -$PG
for i in $(seq 1 20); do kill -0 -- -$PG 2>/dev/null || break; sleep 0.1; done
if kill -0 -- -$PG 2>/dev/null; then echo "2 秒宽限期到，仍存活，发送 SIGKILL"; kill -KILL -- -$PG; fi
```

```text
got TERM, cleaning
2 秒宽限期到，仍存活，发送 SIGKILL
进程组已清空
```

`kill -0` 不发送任何信号，只检查目标是否存在且有权限发信号，是轮询存活状态的标准写法。`docker stop`、`systemctl stop`、Kubernetes 的 Pod 终止都遵循同样的模式，默认宽限期分别是 10 秒、90 秒和 30 秒。

<section class="article-embed-note">
  <p class="article-embed-note-title">两阶段终止的时间线</p>
  <div class="article-diagram-head">
    <span>harness</span>
    <span>命令所在的进程组 / cgroup</span>
  </div>
  <div class="article-flow-stack">
    <div class="article-flow-row is-client">
      <p><b>t0 超时触发</b></p>
      <p>向整个边界发 SIGTERM，开始计时</p>
    </div>
    <div class="article-flow-row is-server">
      <p><b>t0 到 t0+宽限期</b></p>
      <p>进程收到 SIGTERM，刷新缓冲、删除临时文件、通知子进程后退出</p>
    </div>
    <div class="article-flow-row is-client">
      <p><b>轮询</b></p>
      <p>用 kill -0 或 pidfd 检查边界内是否还有进程</p>
    </div>
    <div class="article-flow-row is-server">
      <p><b>宽限期结束</b></p>
      <p>仍有存活进程，发 SIGKILL，不再给任何机会</p>
    </div>
    <div class="article-flow-row is-client">
      <p><b>回收</b></p>
      <p>wait 取走退出状态，关闭管道读端，把结果和超时标记交给模型</p>
    </div>
  </div>
  <p class="article-embed-note-foot">SIGTERM 给进程体面退出的机会，SIGKILL 给 harness 确定结束的保证。</p>
</section>

### 6.7 pidfd：避免 PID 复用误伤

用数字 PID 做清理，还有一个隐蔽的竞争问题。PID 会被回收复用：harness 记下的 PID 1234 对应的进程退出并被回收后，内核可能把 1234 分配给一个完全无关的新进程。如果 harness 在这之后才对 1234 发信号，就会误杀别人。

pidfd 是 Linux 5.3 起引入的解决方案。`pidfd_open(pid)` 返回一个指向该进程的文件描述符，它永远只指向那一个进程，进程退出后再用它发信号会返回 `ESRCH`，而不会落到新进程头上。Linux 6.9 又给 `pidfd_send_signal` 加了 `PIDFD_SIGNAL_PROCESS_GROUP` 标志，可以通过组长的 pidfd 向整个进程组发信号，即使组长已经被回收。

Codex 在关闭它通过 stdio 启动的 MCP 服务器时走的就是这条路径。代码注释写得很直接：Linux 6.9+ 可以通过组长的 pidfd 向进程组发信号；老内核或者受限的沙箱可能拒绝这两个系统调用，这时调用方退回到数字 PGID：

```rust
// openai/codex: codex-rs/utils/pty/src/linux_process_group.rs（节选）
let fd = unsafe { libc::syscall(libc::SYS_pidfd_open, pid, 0_u32) };
// ...
libc::syscall(
    libc::SYS_pidfd_send_signal,
    self.0.as_raw_fd(),
    signal,
    std::ptr::null::<libc::siginfo_t>(),
    libc::PIDFD_SIGNAL_PROCESS_GROUP,
)
```

至于 shell 工具本身，Codex 用的仍是数字 PGID：用户主动取消（而不是超时）时，它先发 SIGTERM，给 50 毫秒的宽限期（`CANCELLATION_TERMINATION_GRACE_PERIOD`），再对剩余成员发 SIGKILL；超时则直接对整个进程组发 SIGKILL。另外，它在 `pre_exec` 里调用了 `prctl(PR_SET_PDEATHSIG, SIGTERM)`，使得 harness 自己被杀死时，直接子进程会收到 SIGTERM。需要注意的是，这个属性只作用于直接子进程，并且在子进程 exec 一个 setuid 程序时会被清除，它只是一层补充保护。

参考：[pidfd_open(2)](https://man7.org/linux/man-pages/man2/pidfd_open.2.html)、[pidfd_send_signal(2)](https://man7.org/linux/man-pages/man2/pidfd_send_signal.2.html)。

<section class="article-embed-note">
  <p class="article-embed-note-title">几种清理手段对照</p>
  <table class="article-compare-table">
    <thead>
      <tr>
        <th>手段</th>
        <th>能清到哪里</th>
        <th>会漏掉什么</th>
      </tr>
    </thead>
    <tbody>
      <tr>
        <td>kill(pid)</td>
        <td>只有直接子进程</td>
        <td>全部后代，它们成为孤儿</td>
      </tr>
      <tr>
        <td>kill(-pgid)</td>
        <td>同一进程组的所有成员</td>
        <td>自己 setsid / setpgid 离开的后代</td>
      </tr>
      <tr>
        <td>pidfd + 进程组标志</td>
        <td>同上，且不受 PID 复用影响</td>
        <td>同上；需要 Linux 6.9 以上</td>
      </tr>
      <tr>
        <td>PR_SET_PDEATHSIG</td>
        <td>harness 死亡时通知直接子进程</td>
        <td>孙进程及以下</td>
      </tr>
      <tr>
        <td>cgroup.kill</td>
        <td>cgroup 内全部进程，无论分组</td>
        <td>几乎不漏；需要能创建和委派 cgroup</td>
      </tr>
    </tbody>
  </table>
  <p class="article-embed-note-foot">边界越牢，需要的权限和环境支持也越多。</p>
</section>

## 七、stdio 缓冲：输出为什么迟迟不来

### 7.1 缓冲在哪一层

讨论输出缓冲时，必须先分清两层缓冲。

- <strong>用户态缓冲</strong>：C 标准库（glibc）为每个 `FILE` 流在进程内存里维护的缓冲区。`printf` 先写到这里，满足条件时才通过 `write` 系统调用交给内核。Python、Node.js 等运行时有各自的等价实现，规则大体相同。
- <strong>内核缓冲</strong>：数据通过 `write` 进入内核后，如果目标是管道，就进入管道的内核缓冲区，读端可以立刻读到。

开篇的输出消失问题，发生在第一层。数据还在子进程的用户态缓冲区里，根本没有进入管道，harness 再怎么读也读不到。

用户态缓冲有三种模式：

| 模式 | 什么时候刷出 | glibc 的默认适用对象 |
|------|--------------|----------------------|
| 无缓冲 | 每次写入立即 `write` | stderr |
| 行缓冲 | 遇到换行，或缓冲区满 | 指向终端的 stdout |
| 全缓冲 | 缓冲区满（通常 4 KiB 或更大），或显式 flush、正常退出 | 指向管道或文件的 stdout |

关键在最后一列：同一个程序，stdout 指向终端时行缓冲，指向管道时全缓冲。库函数在第一次输出时调用 `isatty(1)` 判断 1 号描述符是否是终端，据此选择模式。harness 用管道接管输出，于是几乎所有程序在 harness 里都进入了全缓冲模式。

参考：[setvbuf(3)](https://man7.org/linux/man-pages/man3/setvbuf.3.html)、[stdio(3)](https://man7.org/linux/man-pages/man3/stdio.3.html)。

### 7.2 复现：同一个脚本，五种结果

下面这个 Python 脚本每秒打印一行，共三行：

```python
import time
for i in range(3):
    print(f"step {i}")
    time.sleep(1)
```

为了观察每一行是什么时候到达管道另一端的，用一个小脚本给读到的每一行打上相对时间戳：

```python
# stamp.py：每读到一行，就打印收到它的时刻
import sys, time
t0 = time.monotonic()
for line in sys.stdin:
    print(f"{time.monotonic()-t0:5.2f}s  {line.rstrip()}", flush=True)
```

依次用五种方式运行：

```bash
python3 slow.py | python3 stamp.py                       # A: stdout 是管道
python3 -u slow.py | python3 stamp.py                    # B: -u
PYTHONUNBUFFERED=1 python3 slow.py | python3 stamp.py    # C: 环境变量
script -qfc "python3 slow.py" /dev/null | python3 stamp.py   # D: 套一层 PTY
stdbuf -oL ./c_prog | python3 stamp.py                   # E: C 程序 + stdbuf
```

```text
== A: stdout 是管道
 3.01s  step 0
 3.01s  step 1
 3.01s  step 2
== B: python3 -u
 0.00s  step 0
 1.00s  step 1
 2.01s  step 2
== C: PYTHONUNBUFFERED=1
 0.00s  step 0
 1.01s  step 1
 2.01s  step 2
== D: 套一层 PTY（script）
 0.01s  step 0
 1.00s  step 1
 2.01s  step 2
== E: C 程序，不加 stdbuf / 加 stdbuf -oL
 3.01s  step 0     |   0.00s  step 0
 3.01s  step 1     |   1.00s  step 1
 3.01s  step 2     |   2.00s  step 2
```

A 组的三行在 3.01 秒同时到达，也就是进程退出、缓冲区随之刷出的那一刻。前三秒里，管道另一端什么也没收到。如果这是一个要跑三十分钟的训练脚本，harness 就会看到三十分钟的空白。

B、C 两组通过 `-u` 参数或 `PYTHONUNBUFFERED` 环境变量关闭了 Python 的缓冲，每一行按时到达。D 组没有改动程序，而是用 `script` 给它套了一个伪终端，于是 `isatty(1)` 返回真，程序自动切换到行缓冲。E 组是一个用 `printf` 输出的 C 程序，`stdbuf -oL` 通过 `LD_PRELOAD` 注入一段代码，在程序启动时把 stdout 改成行缓冲。

这几种办法的适用范围并不相同：

- `-u` 和 `PYTHONUNBUFFERED` 只对 Python 有效。Node.js 写 `process.stdout` 到管道时本身是异步写入、不做行缓冲，但很多工具有自己的输出策略。
- `stdbuf` 只对使用 glibc stdio 且没有自己调用 `setvbuf` 的动态链接程序有效，对 Go、Rust 这类不经过 glibc stdio 的程序，以及静态链接的程序无效。
- 套 PTY 最通用，因为它改变的是程序看到的环境，而不是程序本身。代价是输出里会混入终端控制序列、换行变成 `\r\n`、stdout 和 stderr 被合并，许多程序还会因为检测到终端而开始输出彩色和进度条。第二篇专门讨论这个取舍。

### 7.3 超时会把缓冲一起杀掉

缓冲不只是让输出变慢，还会让输出丢失。用户态缓冲区在进程的内存里，只有在进程正常退出（调用 `exit`，而不是 `_exit`）时才会被刷出。进程如果被一个默认动作为终止的信号杀死，缓冲区里的内容就随进程一起消失。

下面用 `timeout` 在 2.5 秒时中断同一个脚本，此时它已经打印了三行中的三行：

```bash
timeout -s TERM 2.5 python3 slow.py | python3 stamp.py     # 管道 + SIGTERM
timeout -s INT  2.5 python3 slow.py | python3 stamp.py     # 管道 + SIGINT
timeout -s TERM 2.5 python3 -u slow.py | python3 stamp.py  # 关闭缓冲 + SIGTERM
```

```text
== timeout -s TERM 2.5（管道，缓冲中）
PIPESTATUS=124
== timeout -s INT 2.5
 2.49s  step 0
 2.49s  step 1
 2.49s  step 2
PIPESTATUS=124
== -u 再 TERM
 0.00s  step 0
 1.00s  step 1
 2.01s  step 2
PIPESTATUS=124
```

第一组一行输出都没有留下。SIGTERM 的默认动作直接终止进程，Python 没有执行任何退出流程，缓冲区里的三行随之丢失。第二组的三行在 2.49 秒同时到达：Python 把 SIGINT 转换成 `KeyboardInterrupt` 异常，异常沿调用栈抛出，解释器走正常退出流程，在退出时刷出了缓冲区。第三组关闭了缓冲，三行早已按时进入管道，SIGTERM 来得再晚也不会丢。

这组实验说明，开篇提到的中断后输出全部消失，并不是 harness 没有保存输出，而是输出从来没有离开过子进程。<strong>缓冲决定了输出什么时候被看到，信号决定了缓冲里的输出还能不能被看到。</strong>

对 harness 来说，这里有三个实用的推论。第一，给子进程设置 `PYTHONUNBUFFERED=1` 这类环境变量几乎没有代价，值得默认加上。第二，两阶段终止的第一阶段如果发 SIGINT 而不是 SIGTERM，对 Python 程序更友好，因为它会触发正常退出；但并非所有程序都这样处理 SIGINT，所以这只能是针对性的优化。第三，告诉模型命令超时时，最好同时告诉它，某些输出可能因缓冲而没有出现，避免模型把没有输出误读为程序没有执行。

<aside class="duang-whisper" aria-label="Duang">
  <div class="duang-whisper-jar-row">
    <img
      class="duang-whisper-jar"
      src="/images/childlike-sketch-process-tree.png"
      alt=""
      width="88"
      height="88"
      loading="lazy"
      decoding="async"
    />
    <span class="duang-whisper-jar-note">话在嘴里</span>
  </div>
  <p class="duang-whisper-body">它其实一直在说，只是话都含在嘴里，没吐出来就被掐了。</p>
  <p class="duang-whisper-sign">Duang</p>
</aside>

## 八、管道容量与死锁

### 8.1 管道有多大

管道的内核缓冲区不是无限的。Linux 从 2.6.11 起默认容量是 65536 字节，即 16 个页，可以用 `fcntl(F_GETPIPE_SZ)` 查询，用 `F_SETPIPE_SZ` 调整（普通用户的上限由 `/proc/sys/fs/pipe-max-size` 决定，默认 1 MiB）。下面用非阻塞写测一下，在没有人读的情况下能写进去多少：

```python
import os, fcntl
F_GETPIPE_SZ = 1032
r, w = os.pipe()
print("F_GETPIPE_SZ =", fcntl.fcntl(w, F_GETPIPE_SZ))
os.set_blocking(w, False)
n = 0
try:
    while True:
        n += os.write(w, b"x" * 4096)
except BlockingIOError:
    print("没人读的情况下最多写入", n, "字节，之后 write 返回 EAGAIN")
```

```text
F_GETPIPE_SZ = 65536
没人读的情况下最多写入 65536 字节，之后 write 返回 EAGAIN
```

正常的子进程使用阻塞写，写满之后不会收到 `EAGAIN`，而是在 `write` 系统调用里一直挂起，直到读端读走一部分数据。这是管道的流量控制机制，本身是合理的设计：生产者快于消费者时，生产者被自动减速。问题出在消费者因为某种原因不读的时候。

参考：[pipe(7)](https://man7.org/linux/man-pages/man7/pipe.7.html)。

### 8.2 复现：先读 stdout 再读 stderr 的死锁

harness 用两根独立管道接 stdout 和 stderr 时，最容易写出的代码是：先把 stdout 读到 EOF，再把 stderr 读到 EOF。这段代码在大多数测试里都能正常工作，直到遇到一个往 stderr 写大量日志的命令。

```python
import subprocess, sys
# 子进程：先往 stderr 写 200 KiB 日志，再往 stdout 写一行结果
child = r'''
import sys
sys.stderr.write("w" * 200 * 1024); sys.stderr.flush()
print("RESULT ok")
'''
p = subprocess.Popen([sys.executable, "-c", child],
                     stdout=subprocess.PIPE, stderr=subprocess.PIPE)
p.stdout.read()      # 错误写法：先把 stdout 读到 EOF，再去读 stderr
```

在 5 秒超时下运行，2 秒时查看两个进程在内核里等待什么（`wchan` 列显示进程阻塞在哪个内核函数里）：

```text
    PID    PPID STAT WCHAN                CMD
      9       7 S    anon_pipe_read       python3 /lab/deadlock.py naive
     10       9 S    anon_pipe_write      /usr/bin/python3 -c  import sys ...
```

父进程 9 阻塞在 `anon_pipe_read`：它在等 stdout 管道里的数据。子进程 10 阻塞在 `anon_pipe_write`：它往 stderr 写到 64 KiB 时管道满了，在等有人读 stderr。父进程等子进程写 stdout，子进程等父进程读 stderr，两边都不会前进，这是一个标准的循环等待死锁。直到 `timeout` 在 5 秒时把父进程杀掉，这个局面才结束。

`ps` 的 `wchan` 列是排查这类问题非常有效的工具。看到一方停在 `pipe_read`、另一方停在 `pipe_write`，几乎就可以确定是管道读写顺序出了问题。

### 8.3 正确的读法

避免这个死锁的方法只有一个原则：只要子进程还可能写，所有的读端都必须有人在读。具体实现有几种：

- <strong>使用库提供的并发读取</strong>：Python 的 `Popen.communicate()` 内部在 POSIX 上用 `selectors` 同时监听两根管道，哪根有数据读哪根。同样的子进程改用 `communicate` 后，立刻得到结果：

  ```text
  stdout = b'RESULT ok'  stderr bytes = 204800
  ```

- <strong>每根管道一个读线程或协程</strong>：Go 的 `exec.Cmd` 在 `Stdout`、`Stderr` 被设置为非文件的 `io.Writer` 时，会为每一路启动一个 goroutine 复制数据；Rust 的 tokio、Node.js 的 `child_process` 都是事件驱动地同时读。
- <strong>合并为一根管道</strong>：用 `stderr=subprocess.STDOUT`，或者在 shell 里写 `2>&1`。一根管道就不存在先读哪根的问题。
- <strong>重定向到文件</strong>：子进程写文件，不存在写满阻塞，harness 按需读取。

此外，harness 还必须限制它自己从管道里读进内存的数据量。命令可能输出几 GB 的日志，全部读进内存会让 harness 自己被 OOM 杀掉，全部交给模型则会撑爆上下文窗口。前文提到，Claude Code 在 5 GB 处终止命令，并且只把约 30000 个字符内联给模型；Codex 的 shell 工具对单次命令保留的输出上限是 1 MiB（`DEFAULT_OUTPUT_BYTES_CAP`）。需要注意，超过上限之后 harness 仍然要继续读管道并丢弃多出的部分，而不能停止读取，否则子进程会再次被写满的管道卡住。

<details class="marginalia" open>
  <summary></summary>
  <div class="marginalia-body">
    截断输出时，留头还是留尾很有讲究。编译和测试的关键报错往往在末尾，所以不少 harness 选择保留头尾、省略中间。
  </div>
</details>

## 九、一条完整的轨迹：从 npm run dev 到端口残留

把前面的机制串起来，下面按时间顺序走一遍开篇那个场景：一个没有做进程组隔离、用两根管道接输出的简易 harness，执行 `npm run dev` 并在 120 秒后超时。

```mermaid
sequenceDiagram
  participant M as 模型
  participant H as harness
  participant B as bash（PID 100）
  participant V as vite（PID 103）
  M->>H: 调用 shell 工具：npm run dev
  H->>H: pipe2 两次，得到 stdout、stderr 两根管道
  H->>B: fork，dup2 接好 0/1/2，execve bash -c
  B->>V: fork + exec 两层，vite 继承 1、2 号描述符
  V-->>H: 写 stdout（若被缓冲则迟迟未刷出）
  V->>V: bind 0.0.0.0:3000，开始监听
  Note over H: 120 秒内管道里几乎没有数据
  H->>B: 超时，kill(100, SIGTERM)
  B-->>H: bash 退出，wait 返回 143
  Note over V: PPID 变为 1，成为孤儿，仍持有 :3000
  H->>M: 命令超时，输出为空
  M->>H: 改完代码，再次执行 npm run dev
  H->>M: EADDRINUSE :3000
```

逐步对照：

1. <strong>t=0</strong>，模型调用 shell 工具。harness 创建两根管道，fork 出子进程，在 exec 前用 `dup2` 把 `/dev/null` 和两根管道的写端放到 0、1、2 号位置，关闭多余的描述符，然后 `execve("/bin/bash", ["bash", "-c", "npm run dev"])`。
2. <strong>t≈0.1s</strong>，bash fork 出 npm，npm 再 fork 出执行脚本的 shell 和 vite。它们全部继承了同样的 1、2 号描述符，也全部继承了 harness 的进程组，因为没有人调用 `setsid`。
3. <strong>t≈1s</strong>，vite 绑定 3000 端口，并打印 `Local: http://localhost:3000`。vite 是 Node.js 程序，Node.js 写管道时不经过 stdio 缓冲，这一行会及时到达。然而如果把它换成一个 Python 写的开发服务器，这一行会停在子进程的用户态缓冲区里，因为 stdout 是管道，处于全缓冲模式。
4. <strong>t=0 到 120s</strong>，harness 在管道读端等待。在缓冲的情况下，它几乎读不到数据，如果 harness 有流式展示，用户看到的是一片空白。
5. <strong>t=120s</strong>，harness 判定超时，对它唯一知道的 PID 100 发 SIGTERM。bash 退出，`wait` 返回状态，按约定编码为 143。
6. <strong>紧接着</strong>，npm 和 vite 的父进程消失，它们被重新挂到 1 号进程下。vite 仍然持有 3000 端口，也仍然持有 stdout 管道的写端。
7. <strong>这里还有一个连带问题</strong>：因为 vite 仍然持有管道写端，harness 如果在等 stdout 的 EOF，它会一直等下去。很多 harness 的挂死并不是因为命令没结束，而是因为某个后代进程还拿着管道写端。
8. <strong>t=121s</strong>，harness 告诉模型命令超时、没有输出。模型无从知道后台还有一个 vite。
9. <strong>下一轮</strong>，同样的命令因为端口被占用而失败，模型开始在错误的方向上排查。

如果在第 1 步加上 `setsid`、在第 5 步改为两阶段终止整个进程组、在环境变量里加上无缓冲设置，并且在第 8 步如实告诉模型可能有输出因缓冲丢失，以上问题基本都可以避免。剩下进程组被后代打穿的情况，需要 cgroup 来兜底。

<aside class="duang-whisper" aria-label="Duang">
  <div class="duang-whisper-jar-row">
    <img
      class="duang-whisper-jar"
      src="/images/childlike-sketch-process-tree.png"
      alt=""
      width="88"
      height="88"
      loading="lazy"
      decoding="async"
    />
    <span class="duang-whisper-jar-note">拔树要拔根</span>
  </div>
  <p class="duang-whisper-body">模型以为自己在调 bug，其实是在跟上一轮没收拾的自己抢端口。</p>
  <p class="duang-whisper-sign">Duang</p>
</aside>

## 十、Agent 场景里的常见错误理解

把上面的机制落到 harness 的设计上，可以归纳出几种常见的错误理解。每一种都在实验里有对应的反例。

<strong>错误理解一：杀掉父进程，子进程会跟着退出。</strong>内核不会这样做。子进程会被收养，继续运行。终端里看起来成立，是因为终端关闭时整个会话收到 SIGHUP；在没有控制终端的 harness 里，这层保护并不存在。

<strong>错误理解二：杀进程组就能清干净。</strong>进程组可以被后代用 `setsid` 或 `setpgid` 主动离开。对于守护进程化的服务、显式脱离终端的脚本，只有 cgroup 才能可靠覆盖。

<strong>错误理解三：没有输出说明程序没在跑。</strong>输出可能停留在子进程的用户态缓冲区里。判断程序是否在工作，应该看 `/proc/<pid>/stat` 中的 CPU 时间是否增长、`wchan` 显示它在等什么，或者用 `strace -p` 看它在做什么系统调用，而不是看管道里有没有数据。

<strong>错误理解四：超时后拿到的输出就是全部输出。</strong>被 SIGTERM 或 SIGKILL 杀死的进程，缓冲区里的数据会丢失。harness 交给模型的超时结果，天然是不完整的。

<strong>错误理解五：子进程退出了，管道就会 EOF。</strong>只有当所有持有写端的进程都关闭了写端，读端才会读到 EOF。一个后台运行的孙进程，或者一个因为没有设置 `O_CLOEXEC` 而泄漏了写端的无关子进程，都会让读端永远等下去。

<strong>错误理解六：退出码非零就是命令失败。</strong>141 可能只是 SIGPIPE，下游提前关了管道；143 和 137 说明进程是被信号杀死的，多半是 harness 自己的超时。把这些编码翻译成人能读懂的说明再交给模型，可以省掉很多无效的重试。

<strong>错误理解七：stdin 不用管。</strong>一个继承了打开的 stdin 的命令，可能因为某个工具的启发式判断而去读它，然后无限等待。Codex 在源码里专门为此把 stdin 接到 `/dev/null`。

## 十一、动手实验清单

本文所有实验都可以在一个 Debian 容器里完成。在 Mac 上，用 OrbStack 或 Docker Desktop 执行：

```bash
docker run --rm -it --privileged --cgroupns=private debian:bookworm bash
apt-get update && apt-get install -y strace procps psmisc lsof iproute2 python3 gcc
```

`--privileged` 和 `--cgroupns=private` 只是为了能在容器内创建 cgroup，不要在生产环境照抄。然后依次完成：

1. 用 `ps -o pid,ppid,pgid,sid,stat,cmd` 和 `pstree -p` 观察一棵三层的进程树，注意哪些字段被继承。
2. 用 `strace -f -e trace=pipe2,clone,execve,dup3,openat,wait4` 跟踪一条带管道和重定向的命令，逐行对照 fork、dup2、exec 的顺序。
3. 读 `/proc/<pid>/fd` 和 `/proc/<pid>/status`，找出管道两端的 inode。
4. 写一个不 `wait` 的父进程，观察 `Z` 状态的僵尸；再用 `PR_SET_CHILD_SUBREAPER` 观察孤儿被挂到哪里。
5. 复现只杀直接子进程后 HTTP 服务残留、端口被占用的情况；再用 `setsid` 加 `kill -- -PGID` 清理干净。
6. 让孙进程自己 `setsid` 逃出进程组，然后用 `cgroup.kill` 把它清掉。
7. 写一个捕获 SIGTERM 不退出的进程，实现两阶段终止。
8. 用时间戳脚本对比管道、`-u`、`PYTHONUNBUFFERED`、`script`、`stdbuf` 五种情况下输出的到达时间；再用 `timeout -s TERM` 和 `timeout -s INT` 观察缓冲输出是否丢失。
9. 用非阻塞写测出管道容量；复现先读 stdout 再读 stderr 的死锁，用 `ps -o wchan` 确认双方各自等在哪里，再改用 `communicate()` 解决。

做完这九个实验，前文的每一个结论都可以在自己的机器上得到验证。

## 结语

回到开篇的两个现象。端口残留，是因为 harness 只知道一个 PID，而命令长成了一棵树；输出消失，是因为管道另一头的程序看到自己不在终端里，于是把输出攒了起来，又在被信号杀死时把它们带走了。这两件事都发生在 fork 与 exec 之间那个看不见的空隙里，也都可以在那个空隙里提前处理。

第 7.2 节留下了一个问题：给程序套一层伪终端，能让它恢复行缓冲，代价却是终端控制序列、回显和 stdout 与 stderr 的合并。终端到底是什么，为什么 harness 有时愿意付这个代价，甚至让一个 shell 一直开着，是下一篇要讲的内容：[Linux 学习笔记（二）：终端与 PTY，持久 shell 还是每次快照](/posts/linux-tty-pty-shell/)。
