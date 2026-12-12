---
author: Duang
pubDatetime: 2026-12-12T18:02:00+08:00
title: Linux 学习笔记（二）：终端与 PTY，Agent 的 shell 是持久会话还是每次快照
featured: false
draft: false
tags:
  - Linux
description: Agent 执行 git log 卡住、输出里混进 ^[[32m、export 过的变量下一条命令就丢了，这三类问题都出在命令和 harness 之间有没有终端。本文从 line discipline、控制终端和 PTY 讲起，再对比每条命令新开 shell 加环境快照、持久 PTY 会话两种执行模型。
---

> <strong>系列总览（共 4 篇）</strong>
> ① [进程、文件描述符与缓冲](/posts/linux-process-fd-buffering/)（上一篇）　② 终端与 PTY（本篇）　③ [本地沙箱：bwrap 与 socat](/posts/linux-sandbox-bwrap-socat/)（下一篇）　④ [容器、微虚拟机与排障](/posts/linux-container-microvm-debug/)

> 本篇想弄清三个问题：同一条命令为什么在终端里和在 Agent 里表现不同；Ctrl-C、回显、颜色、分页器分别是谁在处理；一个 Agent harness 应该给命令配一个终端，还是不配。文中所有实验都在 OrbStack 上的 Debian 12 容器里跑过（内核 7.2，aarch64），输出为真实结果，只做了裁剪。

## 开篇：三个看起来无关的现象

使用 Coding Agent 一段时间之后，大多数人都会遇到下面三种情况中的至少一种。

第一种是命令卡住。Agent 执行 `git log`、`man`、`python3 -c 'help(len)'` 这类命令，几十秒没有任何输出，直到超时才被打断。人在终端里执行同样的命令，看到的是一屏内容和底部的 `(END)` 或冒号提示，按 `q` 就能退出；而 Agent 那一侧没有人按 `q`。

第二种是输出里混进乱码。工具结果里出现 `^[[32m`、`^[[0m`、`\r` 和一串重复的进度百分比，模型要么把它们当成内容复述出来，要么因为它们占满了输出上限而看不到真正的报错。

第三种是状态丢失。Agent 在一条命令里执行了 `export FOO=bar` 或 `source .venv/bin/activate`，下一条命令里变量不见了，Python 又回到了系统版本。与此同时，`cd` 却往往是生效的。

这三种现象分别出现在不同的场景里，但它们背后是同一个结构性问题。<strong>命令与 harness 之间有没有一个终端，决定了程序以为自己在和人说话还是在和管道说话；而 harness 是让每条命令都从头开始，还是一直保持同一个 shell，决定了状态如何延续。</strong>前者对应 Linux 的 tty 子系统和伪终端（PTY），后者对应 Agent 执行层最基础的一个设计选择。本篇按这个顺序展开。

<aside class="duang-whisper" aria-label="Duang">
  <div class="duang-whisper-jar-row">
    <img
      class="duang-whisper-jar"
      src="/images/childlike-sketch-terminal-bottle.png"
      alt=""
      width="88"
      height="88"
      loading="lazy"
      decoding="async"
    />
    <span class="duang-whisper-jar-note">有人在等</span>
  </div>
  <p class="duang-whisper-body">分页器在等人按 q。可那一头坐着的是个模型，它连键盘都没有。</p>
  <p class="duang-whisper-sign">Duang</p>
</aside>

## 一、终端从哪里来：从电传打字机到 /dev/pts

### 1.1 一条从硬件延续下来的链路

终端（terminal）这个词最早指的是一台真实的设备。上世纪六七十年代，用户通过电传打字机（teletype，缩写 TTY）或者后来的视频终端（例如 DEC VT100）连接主机：键盘敲下的字符经串口送进主机，主机输出的字符再经串口送回设备打印或显示。Unix 内核为此设计了 tty 子系统，它的职责不只是收发字节，还要替所有程序统一处理一类与人交互相关的工作：把用户敲错的字符删掉、在用户按下回车之前先把一行攒起来、把用户按下的中断键变成信号。

今天的大多数人已经没有见过物理终端，但这条链路在内核里几乎原样保留了下来。具体来说，它由三层组成：

- <strong>终端设备驱动</strong>：负责和底层的字节通道打交道。物理串口对应串口驱动，虚拟控制台对应 VT 驱动，而我们今天最常用的则是伪终端驱动；
- <strong>line discipline</strong>（行规程）：位于驱动和读写进程之间，默认实现叫 N_TTY。回显、行编辑、换行符转换、控制字符转信号，全部发生在这一层；
- <strong>读写这个终端的进程</strong>：shell、vim、less，以及任何把标准输入输出连到终端上的程序。

```mermaid
flowchart TB
  subgraph user["持有主端的一侧"]
    emu["终端模拟器 / sshd / tmux / script / Agent harness"]
  end
  subgraph kernel["内核 tty 子系统"]
    m["PTY 主端 (/dev/ptmx 打开得到的 fd)"]
    ld["line discipline (N_TTY)<br/>回显 · 行缓冲 · \\n 转 \\r\\n · ^C 转 SIGINT"]
    s["PTY 从端 /dev/pts/N"]
  end
  subgraph procs["会话里的进程"]
    sh["bash (会话首进程)"]
    fg["前台进程组: git log | less"]
  end
  emu -- "写入 = 键盘输入" --> m
  m -- "读出 = 屏幕内容" --> emu
  m <--> ld
  ld <--> s
  s <--> sh
  s <--> fg
```

这张图是本文后面所有讨论的地图。需要注意的是，line discipline 位于主端和从端之间，因此无论主端一侧是 iTerm2 还是一个 Python 脚本，从端的程序都会得到完全相同的终端语义。这也意味着，Agent harness 一旦决定给命令分配一个 PTY，它就同时继承了终端的全部行为，包括那些它并不想要的行为。

### 1.2 在 Linux 上看到这条链路

`tty` 命令会打印标准输入所连接的终端设备名。在本文的实验环境里，用 `docker run` 启动容器时带不带 `-t`，结果完全不同：

```bash
# 不带 -t：标准输入是 /dev/null，标准输出是一个管道
docker run --rm linux-lab bash -c 'tty; ls -l /proc/self/fd/0 /proc/self/fd/1'
```

```text
not a tty
lrwx------ 1 root root 64 Dec 12 10:28 /proc/self/fd/0 -> /dev/null
l-wx------ 1 root root 64 Dec 12 10:28 /proc/self/fd/1 -> pipe:[18546]
```

```bash
# 带 -t：docker 在容器里分配了一个 PTY，0 和 1 都指向它的从端
docker run --rm -t linux-lab bash -c 'tty; ls -l /proc/self/fd/0 /proc/self/fd/1' | cat -v
```

```text
/dev/pts/0^M
lrwx------ 1 root root 64 Dec 12 10:28 /proc/self/fd/0 -> /dev/pts/0^M
lrwx------ 1 root root 64 Dec 12 10:28 /proc/self/fd/1 -> /dev/pts/0^M
```

第二段输出里每一行末尾的 `^M` 值得停下来看一眼。程序写出的是 `\n`，到达 docker 客户端时却变成了 `\r\n`，`cat -v` 把其中的 `\r` 显示为 `^M`。这一步转换既不是 bash 做的，也不是 docker 做的，而是 line discipline 在输出路径上根据 termios 的 ONLCR 标志完成的。它是一个很小的证据，说明只要中间隔着一个终端，程序写出的字节和对端读到的字节就不再一一对应。

## 二、line discipline 与 termios：内核替程序做了哪些事

### 2.1 termios：描述终端行为的一组开关

line discipline 的行为由 termios 参数控制。termios 是 POSIX 定义的一个结构体，按四组标志描述终端：输入标志（例如 ICRNL，把输入的回车转换成换行）、输出标志（例如 ONLCR）、控制标志（波特率、字符位宽等，对 PTY 基本没有意义），以及本地标志（ICANON、ECHO、ISIG 等）。此外还有一组控制字符，规定哪个按键对应中断、退格、文件结束。`stty -a` 打印的就是当前终端的这组设置：

```text
speed 38400 baud; rows 0; columns 0; line = 0;
intr = ^C; quit = ^\; erase = ^?; kill = ^U; eof = ^D; eol = <undef>;
eol2 = <undef>; swtch = <undef>; start = ^Q; stop = ^S; susp = ^Z; rprnt = ^R;
werase = ^W; lnext = ^V; discard = ^O; min = 1; time = 0;
-parenb -parodd -cmspar cs8 -hupcl -cstopb cread -clocal -crtscts
-ignbrk -brkint -ignpar -parmrk -inpck -istrip -inlcr -igncr icrnl ixon -ixoff
-iuclc -ixany -imaxbel -iutf8
opost -olcuc -ocrnl onlcr -onocr -onlret -ofill -ofdel nl0 cr0 tab0 bs0 vt0 ff0
isig icanon iexten echo echoe echok -echonl -noflsh -xcase -tostop -echoprt
echoctl echoke -flusho -extproc
```

这份输出可以按下面的方式读。第二行的 `intr = ^C` 表示 Ctrl-C 被定义为中断字符；最后两行的 `isig icanon echo` 表示信号生成、规范模式和回显都处于开启状态；倒数第三行的 `onlcr` 解释了上一节看到的 `^M`；`-tostop` 表示后台进程向终端写输出时不会被停住，这一点会在第三节用到。第一行的 `rows 0; columns 0` 则说明当前没有人设置过窗口大小，这一点会在第六节用到。完整的字段定义见 [termios(3)](https://man7.org/linux/man-pages/man3/termios.3.html)。

### 2.2 规范模式：内核替你攒一行

ICANON 打开时，终端工作在规范模式（canonical mode）。在这种模式下，line discipline 会先把输入攒在自己的缓冲区里，处理退格（erase）、删除整行（kill）、删除一个词（werase）这些编辑操作，直到收到换行符或文件结束字符，才让程序的 `read` 返回一整行。这就是为什么一个最简单的 C 程序调用 `fgets` 读终端时，用户在按回车之前可以随意修改输入，而程序本身完全不需要写任何行编辑代码。

规范模式有一个容易被忽略的边界。termios(3) 明确写道，Linux 上规范模式的一行最长 4096 个字符（含换行），超出的部分会被截断。对人来说这几乎不可能触发，但对通过 PTY 向程序灌入长文本的 harness 来说，这是一个真实存在的上限。如果 harness 试图把一段很长的 JSON 或 heredoc 直接写进一个处于规范模式的 `cat` 或 `python3` 的标准输入，超长的行会在内核里被静默截断。

### 2.3 回显与原始模式

ECHO 打开时，line discipline 会把收到的输入字符原样写回输出方向，于是用户能在屏幕上看到自己敲的字。密码输入时程序会临时关闭 ECHO，这就是 `sudo` 输入密码时屏幕上什么都不显示的原因。

vim、less 和 bash 自带的 readline 则走得更远：它们需要每按一个键就立即响应，而不是等到回车，因此会通过 `tcsetattr` 关闭 ICANON 和 ECHO，进入通常所说的原始模式（raw mode）或非规范模式。在这种模式下，line discipline 不再攒行，也不再回显，每个字节到达后立即交给程序，回显和编辑全部由程序自己完成。在实验容器里执行 `stty raw -echo` 后再看 `stty -a`，可以看到标志位发生了相应变化，而且输出不再带 `^M`，因为 `stty raw` 同时关闭了 OPOST 输出处理：

```text
-ignbrk -brkint -ignpar -parmrk -inpck -istrip -inlcr -igncr -icrnl -ixon -ixoff
```

这一点对理解后文的持久 shell 很重要。交互式 bash 在等待你输入命令时，终端处于 readline 设置的非规范模式，回显由 readline 负责；当你按下回车、bash 开始执行命令时，readline 会把终端恢复成规范模式，再把终端交给命令。换句话说，同一个 PTY 在一条命令的生命周期里会经历两种模式，持有主端的一方看到的回显也来自两个不同的地方。

<details class="marginalia" open>
  <summary></summary>
  <div class="marginalia-body">
    vim 崩溃后终端不回显、回车不换行，就是程序进入原始模式后没来得及恢复 termios。盲敲 <code>stty sane</code> 加回车（必要时用 Ctrl-J 代替回车）就能救回来。
  </div>
</details>

### 2.4 Ctrl-C 不是程序读到的字符

ISIG 打开时，line discipline 会检查每个输入字节是否等于某个控制字符。如果收到的是 VINTR（默认 Ctrl-C，即字节 0x03），它不会把这个字节交给程序，而是向终端的前台进程组发送 SIGINT；Ctrl-\ 对应 SIGQUIT，Ctrl-Z 对应 SIGTSTP。这意味着，按下 Ctrl-C 之后发生的事情完全由内核决定，前台程序只能选择如何处理收到的信号，而不能决定这个信号发给谁。

对 Agent harness 来说，这条机制有一个直接推论：如果命令运行在 PTY 上，harness 向主端写入一个字节 `\x03`，效果与人按下 Ctrl-C 完全相同。第七节会用这个特性实现持久会话里的超时中断。

## 三、会话、控制终端与作业控制

上一节反复提到前台进程组。要说清楚 Ctrl-C 为什么只打断 `sleep` 而不打断 bash，就需要先说清楚终端与进程之间的归属关系。进程组和会话的基础概念在[上一篇](/posts/linux-process-fd-buffering/)已经介绍过，本节只讲它们和终端相交的部分。

### 3.1 控制终端

一个会话可以拥有一个控制终端（controlling terminal）。通常的建立过程是：某个进程调用 `setsid` 创建新会话并成为会话首进程，随后打开一个尚未被任何会话占用的终端设备（或者显式调用 `ioctl(fd, TIOCSCTTY)`），这个终端就成为该会话的控制终端，会话首进程则成为它的控制进程。会话里的所有进程都可以通过特殊路径 `/dev/tty` 访问这个终端，不管它们的标准输入输出被重定向到了哪里。

`/dev/tty` 这个细节解释了 Agent 场景里一类很难排查的卡顿。`sudo` 读取密码、`ssh` 确认主机指纹、`git` 通过 credential helper 询问用户名时，读的都是 `/dev/tty` 而不是标准输入。因此，即使 harness 把命令的标准输入接到了 `/dev/null`，只要命令所在的会话还有控制终端，这些程序依然会打开终端等待输入。反过来，如果会话根本没有控制终端，`sudo` 会直接报出 `a terminal is required to read the password` 之类的错误并退出。对 Agent 而言，后一种结果反而更好：立即失败的命令比无限等待的命令更容易处理。

### 3.2 前台进程组与作业控制

一个控制终端在同一时刻只有一个前台进程组，由 `tcsetpgrp` 设置。交互式 bash 开启了作业控制（job control）：它把每条命令（包括管道里的所有进程）放进一个独立的进程组，执行前台命令时把终端的前台进程组切换成这个新组，命令结束后再切回自己。下面是实验里 bash 正在执行 `sleep 100` 时的快照，其中 TPGID 列是终端当前的前台进程组：

```text
    PID    PPID    PGID     SID   TPGID TT       STAT COMMAND
      6       1       6       6       7 pts/0    Ss   bash
      7       6       7       6       7 pts/0    S+   sleep
```

bash 和 sleep 属于同一个会话（SID 都是 6），但处于不同的进程组。TPGID 为 7，即 sleep 所在的组，STAT 列里的 `+` 也标出了前台进程组。此时向主端写入 `\x03`，SIGINT 只会发给进程组 7，bash 本身不受影响。实验结果与此一致：

```text
after ^C: b'^C\r\n$ '
b'echo still-alive $?\r\nstill-alive 130\r\n$ '
```

`^C` 是 line discipline 根据 ECHOCTL 标志回显出来的；bash 随即打印了新的提示符，`$?` 为 130，即 128 加上 SIGINT 的编号 2，说明 sleep 是被信号终止的。

作业控制还规定了后台进程组访问终端的规则。后台进程读控制终端时，内核向它发送 SIGTTIN，默认动作是停止进程；如果终端设置了 TOSTOP，后台进程写终端时也会收到 SIGTTOU。前面 `stty -a` 显示默认是 `-tostop`，所以后台进程向终端写输出是允许的，只有读会被拦住。在实验中让一个后台的 `cat` 去读终端，bash 的 `jobs -l` 给出了明确的结果：

```text
[1]+     7 Stopped (tty input)     cat
```

这条规则对 Agent 的意义在于：在一个持久的交互式 shell 里，如果模型用 `&` 把一个需要读输入的程序放到后台，这个程序不会报错，而是安静地停在那里，直到会话结束。

### 3.3 挂断：SIGHUP 与遗留进程

终端还有一个与 Agent 相关的行为：挂断（hangup）。当 PTY 的主端被关闭，内核会向从端所属会话的控制进程发送 SIGHUP。bash 手册对此的描述是：shell 收到 SIGHUP 时默认退出，交互式 shell 在退出前会把 SIGHUP 转发给所有作业；被 `disown -h` 标记的作业，以及用 `nohup` 启动并忽略了 SIGHUP 的进程不会受影响。

实验里做了两组对照。第一组使用默认设置：bash 在后台启动 `sleep 100`，然后 harness 关闭主端。结果是 bash 被 SIGHUP 终止，后台的 sleep 也收到了转发的 SIGHUP 并退出（它在 `ps` 里显示为 `Z`，原因是它的父进程 bash 已经退出，而接管它的容器 1 号进程没有回收子进程，这是上一篇讲过的僵尸进程问题）。第二组在 bash 里设置了 `trap '...' HUP`，替换掉默认处理：

```text
bash exit: signaled= False sig= None code= 1
GOT-HUP
     10 S    sleep
```

这一次 bash 执行了 trap，随后因为读终端失败而退出，没有转发 SIGHUP，后台的 sleep 依然处于运行状态。由此可见，关闭 PTY 主端只能可靠地结束会话首进程，至于会话里的其他进程是否随之结束，取决于 shell 的配置和进程自身的信号处理。harness 在销毁一个持久会话时，如果只是关闭主端，就可能留下一批不再属于任何人的进程。完整的清理需要上一篇讲的按进程组或按 cgroup 终止。

## 四、PTY：内核给软件准备的一对假终端

### 4.1 主端与从端

伪终端（pseudoterminal，PTY）是一对相互连接的字符设备。从端（slave）对程序来说就是一个普通终端，可以被设置为控制终端，`isatty` 对它返回真；主端（master）则交给扮演终端的那个程序。向主端写入的字节经过 line discipline 后出现在从端的输入方向，相当于有人在键盘上敲字；程序写入从端的字节经过 line discipline 后从主端读出，相当于屏幕上显示的内容。

Linux 同时支持 BSD 风格和 UNIX 98 风格两种 PTY，[pty(7)](https://man7.org/linux/man-pages/man7/pty.7.html) 说明 BSD 风格自 2.6.4 起已被视为过时，新程序应当使用 UNIX 98 接口。后者的流程如下：

1. 打开 `/dev/ptmx`（或调用 [posix_openpt](https://man7.org/linux/man-pages/man3/posix_openpt.3.html)），得到一个新主端的文件描述符；
2. 调用 `grantpt` 和 `unlockpt` 设置从端的权限并解锁；
3. 调用 `ptsname` 得到从端路径，形如 `/dev/pts/3`；
4. `fork` 出子进程，子进程调用 `setsid` 创建新会话，打开从端使其成为控制终端，再把从端 `dup2` 到 0、1、2 三个文件描述符上，最后 `exec` 目标程序。

glibc 的 [forkpty](https://man7.org/linux/man-pages/man3/forkpty.3.html) 把后三步封装成一个调用，Python 标准库的 [pty.fork](https://docs.python.org/3/library/pty.html) 又在它之上做了一层封装。下面是一个最小的 Python 示例，它启动一个运行在 PTY 上的交互式 bash：

```python
import os, pty

pid, master = pty.fork()          # 子进程里：新会话 + 从端成为控制终端 + 0/1/2 指向从端
if pid == 0:
    os.environ["PS1"] = "$ "
    os.execvp("bash", ["bash", "--norc", "--noprofile", "-i"])

os.write(master, b"echo hi\n")    # 相当于在键盘上敲 echo hi 回车
print(os.read(master, 4096))      # 相当于读屏幕：b'echo hi\r\nhi\r\n$ '
```

读出的内容里同时包含了回显的命令本身、命令的输出和下一个提示符，并且全部换行都被转换成了 `\r\n`。这正是持有主端的一方所面对的原始数据：它看到的是一块屏幕，而不是一条命令的标准输出。

<section class="article-embed-note">
  <p class="article-embed-note-title">一个字节在 PTY 里走两遍</p>
  <div class="article-diagram-head">
    <span>主端一侧 Harness</span>
    <span>从端一侧 bash 与命令</span>
  </div>
  <div class="article-flow-stack">
    <div class="article-flow-row is-client">
      <p><b>写入 echo hi\n</b></p>
      <p>相当于键盘输入，先进入 line discipline</p>
    </div>
    <div class="article-flow-row is-server">
      <p><b>readline 逐字节读取</b></p>
      <p>bash 在非规范模式下自己回显每个字符</p>
    </div>
    <div class="article-flow-row is-server">
      <p><b>命令执行，写出 hi\n</b></p>
      <p>bash 先把终端切回规范模式，再交给命令</p>
    </div>
    <div class="article-flow-row is-client">
      <p><b>读出 echo hi\r\nhi\r\n$ </b></p>
      <p>回显、输出、提示符混在同一条字节流里，换行已变成 \r\n</p>
    </div>
  </div>
  <p class="article-embed-note-foot">主端读到的是屏幕内容，命令输出只是其中的一部分。</p>
</section>

### 4.2 谁在持有主端

理解了主从结构之后，会发现我们日常接触的很多程序本质上都是 PTY 主端的持有者：

- <strong>终端模拟器</strong>（iTerm2、GNOME Terminal、VS Code 的集成终端）：把键盘事件写进主端，把读到的字节交给一个 VT100 兼容的解析器渲染成屏幕；
- <strong>sshd</strong>：在服务端为每个带终端的连接分配一个 PTY，把网络上收到的字节写进主端，把读到的字节加密发回客户端。`ssh -T` 不分配 PTY，`ssh -t` 强制分配；
- <strong>tmux 和 screen</strong>：它们自己是一层终端模拟器。tmux 为每个窗格持有一个 PTY 主端，同时又运行在外层终端的从端上，所以一次按键要经过两层 line discipline；
- <strong>script</strong>：把一个程序放在 PTY 上运行，并把主端读到的全部字节写进文件，是观察真实终端字节流最简单的工具；
- <strong>expect</strong> 和 Python 的 pexpect：在主端上按模式匹配输出、按脚本写入输入，用来自动化交互式程序；
- <strong>docker run -t</strong>、`kubectl exec -t`：在容器内分配 PTY，再把主端的数据通过 API 转发给客户端；
- <strong>Agent harness</strong>：当它选择给命令分配终端时，它就是这个列表里的新成员，并且需要独自完成终端模拟器和人共同完成的工作。

<details class="marginalia interview" open>
  <summary></summary>
  <div class="marginalia-body">
    常见追问：ssh 远程执行命令时 Ctrl-C 为什么有时只断开连接、远端进程还在。答案是没有分配 PTY 时，^C 只是本地终端产生的 SIGINT，杀掉的是本地 ssh 客户端；加 -t 之后 ^C 作为字节 0x03 传到远端 PTY，由远端 line discipline 转成 SIGINT。
  </div>
</details>

## 五、isatty：程序如何判断有没有人在看

### 5.1 同一条命令，两种行为

[isatty(3)](https://man7.org/linux/man-pages/man3/isatty.3.html) 只做一件事：判断一个文件描述符是否指向终端。然而，大量命令行程序都把它当作判断面前有没有人的依据，并据此切换输出风格。实验里，同一段 Python 在带 `-t` 的容器中直接运行和接到管道后运行，结果分别是：

```text
stdin True stdout True
--- pipe:
stdout False
```

`ls` 也是同样的逻辑。`--color=auto` 的含义是仅当标准输出是终端时才输出颜色：

```text
^[[0m^[[01;34m/^[[0m^M      # 标准输出是 PTY
/^M                         # 标准输出接到 cat
```

据我的观察，依赖 isatty 切换行为的程序大致可以分成以下几类，每一类在 Agent 场景下都对应一种具体的问题：

| 行为 | 连着终端时 | 连着管道时 | 对 Agent 的影响 |
|---|---|---|---|
| 颜色 | 输出 SGR 转义序列 | 纯文本 | 有终端时输出里混入 `^[[` 序列 |
| 分页器 | git、man、systemctl、pydoc 调起 less | 直接输出 | 有终端时卡在分页器等待按键 |
| 进度条 | 用 `\r` 反复覆盖同一行 | 关闭或改成逐行日志 | 有终端时输出膨胀，最终状态需要解析 |
| 交互提示 | 询问确认、选择、密码 | 使用默认值或报错退出 | 有终端时可能无限等待 |
| stdio 缓冲 | 标准输出行缓冲 | 全缓冲 | 无终端时输出延迟出现（见上一篇） |
| 行编辑 | 启用 readline 等 | 关闭 | 有终端时回显和光标序列混入输出 |

这张表揭示了 Agent 执行层的一个根本矛盾：有终端时，程序会表现得像在和人交互，输出里充满给人看的装饰，并且可能停下来等人；没有终端时，程序会表现得像在批处理，输出干净，但某些程序会拒绝工作，或者把本应实时出现的输出攒在缓冲区里。没有一种选择能同时满足所有程序。

### 5.2 用环境变量把程序推向非交互

由于 isatty 的判断写死在程序里，harness 能做的是通过一组约定俗成的环境变量，在给不给终端之外再推一把。常见的有以下几个，它们都是各个程序自己读取的约定，而不是内核机制，所以生效范围要以具体程序的文档为准：

- `TERM=dumb`：告诉程序终端不支持光标控制和颜色。readline、less、pydoc 等会退回到最朴素的行为；
- `NO_COLOR=1`：[no-color.org](https://no-color.org/) 提出的约定，支持它的程序会关闭彩色输出；
- `PAGER=cat`、`GIT_PAGER=cat`、`MANPAGER=cat`：让需要分页的程序把分页器换成 `cat`，从源头上消除等待按键；
- `GIT_TERMINAL_PROMPT=0`：禁止 git 在需要凭据时向终端询问，直接失败；
- `DEBIAN_FRONTEND=noninteractive`：让 apt 和 debconf 使用默认答案；
- `CI=true`：很多构建工具和测试框架看到它就会关闭进度动画和交互提示；
- `PYTHONUNBUFFERED=1`：让 Python 不依赖 isatty 判断，始终不缓冲标准输出。

实验中，在一个 `TERM=xterm-256color` 的 PTY 里执行 `python3 -c 'help(len)'`，pydoc 调起了分页器，主端读到的最后几个字节是反色显示的 `(END)`，此时 `ps` 能看到一个名为 `pager` 的进程（Debian 上它通过 alternatives 指向 less）一直处于前台：

```text
pager tail: b'...\x1b[1mlen\x1b[0m(obj, /)\r\n    Return the number of items in a container.\r\n\x1b[7m(END)\x1b[27m\x1b[K'
    PID STAT COMMAND
     12 S+   python3
     16 S+   pager
```

把同一条命令改成 `PAGER=cat python3 -c 'help(len)' | head -3` 之后，输出立即返回，退出码为 0。值得一提的是，第一次实验时我把 `TERM` 设成了 `dumb`，pydoc 当时根本没有调起分页器。同一条命令能不能复现分页器卡死，取决于 TERM 是什么，这也说明这类问题在 Agent 日志里往往表现为偶发。

<aside class="duang-whisper" aria-label="Duang">
  <div class="duang-whisper-jar-row">
    <img
      class="duang-whisper-jar"
      src="/images/childlike-sketch-terminal-bottle.png"
      alt=""
      width="88"
      height="88"
      loading="lazy"
      decoding="async"
    />
    <span class="duang-whisper-jar-note">假装没人</span>
  </div>
  <p class="duang-whisper-body">给 Agent 配环境变量，说白了就是一遍遍告诉程序：别客气，这里没人，直接说结果。</p>
  <p class="duang-whisper-sign">Duang</p>
</aside>

## 六、ANSI 转义序列与窗口大小

### 6.1 屏幕不是字节流

终端模拟器收到的字节流里，除了可见字符，还有大量以 ESC（0x1b）开头的控制序列。它们由 ECMA-48 标准定义，实际的兼容性通常参考 xterm 的 [ctlseqs](https://invisible-island.net/xterm/ctlseqs/ctlseqs.html) 文档。对 Agent 来说最常见的有三类：

- <strong>CSI 序列</strong>（ESC `[` 开头）：`ESC[1;31m` 设置红色粗体，`ESC[0m` 复位，`ESC[K` 清除到行尾，`ESC[2J` 清屏，`ESC[?2004h` 和 `ESC[?2004l` 开启和关闭 bracketed paste；
- <strong>OSC 序列</strong>（ESC `]` 开头，以 BEL 或 ESC `\` 结束）：设置窗口标题、输出超链接，以及第七节会用到的 OSC 133 命令边界标记；
- <strong>单字节控制字符</strong>：`\r` 让光标回到行首，`\b` 后退一格。进度条就是靠 `\r` 不断覆盖同一行实现的。

用 `script` 把几条命令放在 PTY 上运行，再用 `cat -v` 查看录下来的原始字节，可以直接看到这些序列：

```bash
export TERM=xterm-256color
script -q -c 'ls --color=auto -d /etc /tmp; printf "\033[1;31mERR\033[0m\n"; python3 progress.py' out.log
cat -v out.log
```

```text
^[[0m^[[01;34m/etc^[[0m  ^[[30;42m/tmp^[[0m^M
^[[1;31mERR^[[0m^M
^M10%^M20%^M30% done^M
```

第三行来自一个每次先写 `\r` 再写百分比的小脚本。人在终端里只会看到最后的 `30% done`，因为前两次输出被光标回到行首后覆盖掉了；而按字节读取的一方会看到全部三次。更值得注意的是，同一个脚本在没有终端时运行，输出完全一样：

```text
^M10%^M20%^M30% done
```

这个脚本没有检查 isatty，所以不给终端并不能消除它产生的 `\r`。由此可见，转义序列的清理不能只靠不给终端来解决，harness 仍然需要在输出侧做处理。

### 6.2 剥离转义序列的两种做法

处理这些字节通常有两种做法。第一种是用正则表达式删掉 `ESC[...` 形式的 CSI 序列和 OSC 序列，再把 `\r\n` 归一成 `\n`。这种做法简单且足够快，但它处理不了覆盖语义：删掉转义序列之后，`\r10%\r20%\r30%` 会变成三个百分比连在一起，而不是终端上显示的最后一个。

第二种是在 harness 里运行一个无界面的终端模拟器（例如 xterm.js 的 headless 模式或 Python 的 pyte），把字节流喂进去，然后读取模拟出来的屏幕内容。这种做法能得到与人眼所见一致的结果，代价是需要维护屏幕尺寸和滚动缓冲，并且全屏程序（vim、top）的输出会变成一帧帧画面，而不是可以追加的日志。从我的判断来看，一次性命令更适合第一种做法，长期运行的交互会话更适合第二种。

### 6.3 窗口大小与 SIGWINCH

终端的行数和列数保存在内核的 tty 结构里，由主端一侧通过 `ioctl(TIOCSWINSZ)` 设置，程序通过 `ioctl(TIOCGWINSZ)` 读取，`stty size` 是它的命令行版本。设置值发生变化时，内核向前台进程组发送 SIGWINCH，接收方据此重新排版。完整的 ioctl 列表见 [ioctl_tty(2)](https://man7.org/linux/man-pages/man2/ioctl_tty.2.html)。

本文第二节的 `stty -a` 显示 `rows 0; columns 0`，原因是实验时 docker 客户端自身并不运行在真实终端里，所以没有人设置过窗口大小。在自己写的 PTY 驱动里补上这一步之后，结果如下：

```python
fcntl.ioctl(master, termios.TIOCSWINSZ, struct.pack("HHHH", 40, 132, 0, 0))  # 40 行 132 列
```

```text
b"tty; stty size; trap 'echo GOT-WINCH' WINCH\r\n/dev/pts/0\r\n0 0\r\n$ "
b'\r      ...      \r$ GOT-WINCH\r\nstty size\r\n40 132\r\n$ '
```

设置之前 `stty size` 返回 `0 0`；设置之后 bash 立即收到 SIGWINCH 并执行了 trap，readline 还用一串空格和 `\r` 重绘了当前行。对 harness 来说，窗口大小是一个会影响输出形态的参数：宽度为 0 时很多程序退回 80 列；宽度太窄时表格类输出会被折行；宽度很大时进度条和分隔线会变得很长。我的建议是在创建 PTY 时显式设置一个固定尺寸，而不是依赖默认值。

## 七、两种执行模型：每次快照还是持久会话

有了前六节的铺垫，现在可以讨论本文真正要回答的问题：Agent harness 应当如何执行模型给出的 shell 命令。这个问题在底层面临的是隔离性与连续性之间的权衡。如果每条命令都在一个全新的进程里执行，命令之间互不干扰，但用户期待延续的状态（当前目录、虚拟环境、环境变量）会丢失；反过来，如果所有命令都在同一个长期运行的 shell 里执行，状态自然延续，但一条命令留下的问题（挂起的提示、被改坏的选项、后台作业）也会延续到后面所有命令。下面分别看两个极端，以及两个开源或有文档可查的实现各自选择了什么。

```mermaid
flowchart LR
  subgraph A["模型 A：每条命令一个新进程 + 环境快照"]
    a1["source 快照"] --> a2["bash -c 命令<br/>(stdout/stderr 接管道)"]
    a2 --> a3["进程退出<br/>得到退出码"]
    a3 --> a4["重新采集 cwd / env / 函数 / 别名<br/>写回快照"]
  end
  subgraph B["模型 B：一个长期运行的 PTY 会话"]
    b1["bash -i 运行在 PTY 从端"] --> b2["向主端写入: 命令; echo 哨兵$?"]
    b2 --> b3["读主端直到出现哨兵"]
    b3 --> b4["剥离回显 / 转义序列 / 提示符"]
    b4 --> b2
  end
```

### 7.1 模型 A：每条命令一个新进程，加环境快照

模型 A 的做法是，每次执行都启动一个非交互 shell，例如 `bash -c '<命令>'`，把标准输出和标准错误接到管道上，等进程退出后拿到退出码和完整输出。这种模型继承了非交互执行的所有好处：命令结束的判定由进程退出决定，不需要任何猜测；退出码天然可得；输出里没有回显和提示符；一条命令的失败不会污染下一条命令。

它的问题是状态不连续。为了缓解这一点，harness 通常会维护一份环境快照（shell snapshot）：在命令执行前 source 这份快照，在命令执行后重新采集当前目录、导出的变量、函数和别名，写回快照。下面这个不到十行的脚本就是这种机制的最小实现：

```bash
SNAP=/tmp/agent-snap.sh
run() {   # $1 是 Agent 想执行的命令
  bash -c '
    [ -f "$0" ] && source "$0"
    eval "$1"; rc=$?
    { echo "cd $(printf %q "$PWD")"; export -p; declare -f; alias -p; } > "$0.tmp" && mv "$0.tmp" "$0"
    exit $rc' "$SNAP" "$1"
  echo "  [exit=$?]"
}
run 'cd /usr/share; export FOO=bar; greet() { echo "hi $1"; }'
run 'pwd; echo "FOO=$FOO"; greet agent'
run 'python3 -c "import os; print(os.getpid(), os.getppid())"'
run 'python3 -c "import os; print(os.getpid(), os.getppid())"'
```

```text
  [exit=0]
/usr/share
FOO=bar
hi agent
  [exit=0]
13 12
  [exit=0]
17 16
  [exit=0]
```

第二条命令成功地看到了第一条命令设置的目录、变量和函数，而后两条命令打印的 PID 和父进程 PID 都不同，说明每条命令确实运行在一个全新的 shell 里。连续性来自快照，而不是来自进程。

这种模型能恢复的只是可以被序列化成脚本的状态。它无法恢复的是进程本身的状态：后台作业、打开的文件描述符、`ulimit` 以外的进程资源、一个正在运行的 REPL。`source .venv/bin/activate` 之所以能在快照模型下生效，是因为 activate 脚本做的事情只是修改 PATH、设置 VIRTUAL_ENV 和定义一个 `deactivate` 函数，这些恰好都能被 `export -p` 和 `declare -f` 采集到。

<strong>Claude Code 的做法。</strong>根据 Claude Code [官方文档](https://code.claude.com/docs/en/tools-reference)对 Bash 工具的说明，它属于模型 A 的一个变体：每条命令运行在独立的进程里；工作目录会延续，但只有前台命令以退出码 0 结束、并且结束时位于项目目录或额外授权的目录内时才会延续，否则会重置到项目目录，并在工具结果后附上 `Shell cwd was reset to <dir>`；环境变量不延续，一条命令里的 `export` 在下一条命令里不可用；它启动非交互 shell，source 用户的 `~/.zshrc` 或 `~/.bashrc`，并把采集到的别名、函数和 shell 选项应用到后续命令上。需要环境变量跨命令延续时，文档建议在启动前设置 `CLAUDE_ENV_FILE` 指向一个脚本，或者用 SessionStart hook 填充它。前台命令默认超时两分钟，上限默认十分钟，分别由 `BASH_DEFAULT_TIMEOUT_MS` 和 `BASH_MAX_TIMEOUT_MS` 控制。

这正好解释了开篇第三个现象：`cd` 生效而 `export` 丢失，是一个有意为之的设计，而不是缺陷。从我的理解来看，这个取舍背后的考虑是可预期性：目录是几乎每条命令都依赖的上下文，值得延续；而任意环境变量的延续会让命令的行为依赖于不可见的历史。

<strong>Codex 的快照采集。</strong>openai/codex 仓库里的 `codex-rs/shell-command/src/shell_snapshot_capture.rs`（本文核对的是 2026 年 12 月的 main 分支）为 bash 生成的采集脚本包含 `declare -f`（函数）、`shopt -p`（shopt 选项）、`set -o` 中处于开启状态的选项，以及 `alias -p`（别名），并在恢复前先执行 `unalias -a`，以免旧的别名与函数定义冲突。对 zsh 则分别使用 `functions`、`setopt` 和 `alias -L`。这与上面那个最小脚本是同一种思路，只是采集得更完整，并额外处理了凭据类环境变量的安全问题。

### 7.2 模型 B：一个持久的 PTY 会话

模型 B 的做法是，在 PTY 上启动一个交互式 shell，之后把每条命令写进主端，再从主端读回结果。它最大的优点是状态天然延续，不需要任何快照机制，并且交互式程序（REPL、需要确认的安装器、全屏工具）都能正常运行。然而，进程不再随命令退出，harness 必须自己回答几个原本由内核回答的问题。

<strong>第一个问题：命令什么时候结束。</strong>常见的做法有三种。第一种是哨兵标记：在命令后面追加 `; echo __DONE_N__$?`，读到哨兵就认为命令结束，并从哨兵后面解析退出码。第二种是匹配提示符：把 PS1 设置成一个不太可能出现在输出里的字符串，读到它就认为 shell 回到了等待输入的状态。第三种是 OSC 133：让 shell 在提示符和命令前后输出 [semantic prompts](https://gitlab.freedesktop.org/Per_Bothner/specifications/-/blob/master/proposals/semantic-prompts.md) 约定的标记（`ESC]133;A` 表示提示符开始，`ESC]133;D;<退出码>` 表示命令结束），这是 iTerm2、WezTerm 等终端的 shell integration 识别命令边界的方式，VS Code 使用自己扩展的 OSC 633，同时兼容 133。

哨兵法有一个必须处理的细节。回显会让命令行本身先出现在输出里，而命令行里同样包含哨兵字符串。如果只匹配哨兵本身，harness 会在命令还没开始执行时就误判它已经结束。下面这个实验里的驱动只在哨兵后面紧跟数字时才认为命中，因为回显里哨兵后面跟着的是字面量 `$?`：

```python
N = 0
def run(cmd, timeout=3):
    global N; N += 1; marker = "__DONE_%d__" % N
    os.write(master, f"{cmd}; echo {marker}$?\n".encode())
    # 回显的命令行里也有 marker，但后面跟的是字面量 $?，要求后面是数字才算结束
    buf, m = read_until(master, (marker + r"(\d+)").encode(), timeout)
    return buf, (int(m.group(1)) if m else None)
```

```text
'cd /tmp' exit= 0
   raw: b'cd /tmp; echo __DONE_1__$?\r\n__DONE_1__0\r\n$ '
'export FOO=bar' exit= 0
   raw: b'export FOO=bar; echo __DONE_2__$?\r\n__DONE_2__0\r\n'
'pwd; echo $FOO' exit= 0
   raw: b'$ pwd; echo $FOO; echo __DONE_3__$?\r\n/tmp\r\nbar\r\n__DONE_3__0\r\n'
'false' exit= 1
   raw: b'$ false; echo __DONE_4__$?\r\n__DONE_4__1\r\n'
```

这份输出同时暴露了第二个问题。第三条命令的结果开头有一个 `$ `，它是上一条命令结束后打印的提示符，只是在上一次读取时还没到达，于是被算进了下一条命令的输出。在持久会话里，读取是按时间切分的，而不是按命令切分的，任何边界判断都只能近似。

<strong>第二个问题：回显和终端装饰。</strong>上面的输出里，每条命令的结果都以命令行本身的回显开头。实验表明，在会话里先执行一次 `stty -echo` 之后，回显就会消失，无论 bash 是否启用了 readline：

```text
['--norc', '--noprofile', '-i'] ['stty -echo\n'] => b'hi\r\n$ '
```

但回显只是装饰的一部分。当 TERM 不是 `dumb` 时，readline 还会在每个提示符前后输出 bracketed paste 的开关序列：

```text
startup: b'\x1b[?2004h$ '
after: b'echo hi; echo __DONE__$?\r\n\x1b[?2004l\rhi\r\n__DONE__0\r\n\x1b[?2004h$ '
```

这些字节必须在交给模型之前清理掉，否则它们会出现在每一条命令的结果里。

<strong>第三个问题：shell 停在了别的状态。</strong>哨兵法默认 shell 在命令结束后会回到提示符，但这个前提并不总是成立。下面两个实验分别展示了两种常见的失败方式：

```text
unclosed quote => b'echo "unterminated; echo __DONE__$?\r\n> '
set -e => b'set -e; false; echo __DONE__$?\r\n'
bash reaped: True exit code: 1
```

第一种情况里，模型给出的命令少了一个引号，哨兵被吞进了未闭合的字符串，bash 打印出续行提示符 `> ` 等待更多输入，哨兵永远不会出现。第二种情况里，模型在会话里执行了 `set -e`，随后的 `false` 让整个 shell 退出，持久会话就此结束，之前积累的所有状态一并丢失。同类的情况还有 `exit`、`exec`、改坏 PS1 或 PROMPT_COMMAND、`trap` 了 SIGINT 等。在模型 A 里，这些都只影响一条命令；在模型 B 里，它们影响的是整个会话。

<strong>第四个问题：卡住时怎么办。</strong>分页器、密码提示、交互式安装器都会让会话停在一个等待输入的状态。harness 通常在超时之后先向主端写入 `\x03`。根据第三节的实验，这会由 line discipline 转成 SIGINT 发给前台进程组，大多数程序会退出，bash 打印新的提示符，退出码为 130，会话得以保留。然而，有些程序会忽略或捕获 SIGINT（less 收到 `^C` 并不退出，需要 `q`；很多 REPL 收到 `^C` 只是取消当前输入），这时只能升级为终止整个会话，重建 PTY，再通过某种快照机制恢复状态。由此可见，模型 B 在最坏情况下仍然需要模型 A 的快照能力作为兜底。

<aside class="duang-whisper" aria-label="Duang">
  <div class="duang-whisper-jar-row">
    <img
      class="duang-whisper-jar"
      src="/images/childlike-sketch-terminal-bottle.png"
      alt=""
      width="88"
      height="88"
      loading="lazy"
      decoding="async"
    />
    <span class="duang-whisper-jar-note">少个引号</span>
  </div>
  <p class="duang-whisper-body">持久会话最怕的不是命令报错，是命令少个引号。报错会回来，引号没闭上就再也不回来了。</p>
  <p class="duang-whisper-sign">Duang</p>
</aside>

### 7.3 折中：按需分配终端的独立进程

在两个极端之间，还存在一种折中：每条命令仍然是一个独立进程，命令结束的判定仍然交给进程退出，但允许 harness 在需要时给这个进程分配 PTY，并且允许进程在工具调用返回之后继续存活，供模型后续交互。openai/codex 的 unified exec 就采用了这种设计。以下内容来自本文核对时 main 分支的源码：

- `exec_command` 工具的参数里有 `tty`，默认值为 `false`（`codex-rs/core/src/tools/handlers/unified_exec.rs` 中的 `default_tty`）。也就是说，默认情况下命令不会得到终端，只有模型显式要求时才分配，并且这一能力还受 `UnifiedExecTty` 特性开关控制；
- 每次调用有一个 `yield_time_ms`，默认 10000 毫秒，并被限制在 250 到 30000 毫秒之间（`clamp_yield_time` 和 `MIN_YIELD_TIME_MS`、`MAX_YIELD_TIME_MS`）。到时间后，工具先把已经产生的输出返回给模型；如果进程还没有退出，就把它保存下来，并返回一个 `session_id`；
- 模型随后可以调用 `write_stdin`，参数是 `session_id` 和 `chars`，向这个进程写入输入，或者传空字符串只轮询输出。空轮询的等待时间下限是 5000 毫秒；
- 同时保存的进程最多 64 个（`MAX_UNIFIED_EXEC_PROCESSES`），单个进程缓冲的输出上限是 1 MiB（`UNIFIED_EXEC_OUTPUT_MAX_BYTES`）；
- 进程是否结束由 `has_exited` 和 `exit_code` 判断，而不是由哨兵或提示符判断。

这种设计的要点在于，它把命令结束的判定留给了内核，把状态延续交给了上一节提到的 shell 快照，同时又保留了与长期运行程序交互的能力。从我的理解来看，它本质上是把持久会话从 shell 这一层下移到了单个进程这一层：需要持续交互的是那一个 REPL 或开发服务器，而不是整个 shell。

<section class="article-embed-note">
  <p class="article-embed-note-title">三种执行模型对照</p>
  <table class="article-compare-table">
    <thead>
      <tr>
        <th>对比点</th>
        <th>A：新进程 + 快照</th>
        <th>B：持久 PTY 会话</th>
        <th>折中：独立进程，按需 PTY</th>
      </tr>
    </thead>
    <tbody>
      <tr>
        <td>命令结束判定</td>
        <td>进程退出</td>
        <td>哨兵、提示符或 OSC 133</td>
        <td>进程退出，超时先返回部分输出</td>
      </tr>
      <tr>
        <td>退出码</td>
        <td>直接可得</td>
        <td>从哨兵解析</td>
        <td>直接可得</td>
      </tr>
      <tr>
        <td>输出清洁度</td>
        <td>无回显、无提示符</td>
        <td>需剥离回显、提示符、转义序列</td>
        <td>默认无终端，开启后同 B</td>
      </tr>
      <tr>
        <td>状态延续</td>
        <td>靠快照，限于可序列化状态</td>
        <td>天然延续，包括后台作业</td>
        <td>靠快照，长期进程单独保留</td>
      </tr>
      <tr>
        <td>交互程序</td>
        <td>不支持</td>
        <td>支持</td>
        <td>支持，需模型显式写入</td>
      </tr>
      <tr>
        <td>失败的影响范围</td>
        <td>一条命令</td>
        <td>整个会话</td>
        <td>一个进程</td>
      </tr>
    </tbody>
  </table>
  <p class="article-embed-note-foot">结束判定越依赖内核，harness 越可靠；状态延续越依赖进程，故障范围越大。</p>
</section>

我们认为，对于大多数 Coding Agent 的工作负载，默认不分配终端、按命令隔离、用快照延续目录和少量 shell 状态，是更稳妥的起点。这是因为 Agent 执行的绝大多数命令是构建、测试、搜索和版本控制，它们本来就是为脚本和 CI 设计的，不需要终端；而真正需要终端的少数场景（REPL、交互式安装、调试器）可以通过按需分配 PTY 的独立进程来承接。持久 PTY 会话的价值在于还原人的使用体验，但它把 shell 的全部可变状态都变成了 harness 需要防御的对象。

## 八、一条轨迹：持久会话里的一次超时

为了把前面的机制串起来，下面按时间顺序走一遍：一个采用模型 B 的 harness，执行模型给出的 `python3 -c 'help(len)'`，遇到分页器，最后在超时后恢复。每一步都标出是谁在做事。

1. <strong>t0，创建会话。</strong>harness 打开 `/dev/ptmx` 得到主端，`fork` 出子进程。子进程调用 `setsid` 成为新会话的首进程，打开 `/dev/pts/0`，使其成为控制终端，把 0、1、2 指向它，然后 `exec` 交互式 bash。harness 用 `TIOCSWINSZ` 设置 40 行 132 列。
2. <strong>t1，bash 等待输入。</strong>bash 初始化 readline，通过 `tcsetattr` 关闭 ICANON 和 ECHO，输出 `ESC[?2004h$ `。harness 读到提示符，认为会话就绪。
3. <strong>t2，写入命令。</strong>harness 向主端写入 `python3 -c 'help(len)'; echo __DONE_1__$?\n`。这些字节经过 line discipline，由于此时处于非规范模式，每个字节立即交给 readline，readline 自己把它们回显出来。
4. <strong>t3，bash 执行命令。</strong>readline 读到换行，把终端恢复为规范模式并输出 `ESC[?2004l`。bash 为这条命令创建新进程组，调用 `tcsetpgrp` 把它设为前台进程组，然后 `fork` 并 `exec` python3。
5. <strong>t4，程序检测终端。</strong>pydoc 发现标准输出是终端，并且 TERM 不是 `dumb`，于是启动分页器 less，把帮助文本写入它的标准输入。less 通过 `tcsetattr` 关闭 ICANON 和 ECHO，但保留了 ISIG，画出第一屏和反色的 `(END)`，然后阻塞在读 `/dev/tty` 上。实验里在这一刻从主端读取 termios，得到的正是 `ISIG= True ICANON= False ECHO= False`。
6. <strong>t5，harness 等待哨兵。</strong>主端源源不断地读到带转义序列的屏幕内容，但哨兵始终没有出现，因为 `echo __DONE_1__$?` 要等 python3 退出才会执行。
7. <strong>t6，超时，写入 Ctrl-C。</strong>到达超时时间后，harness 向主端写入 `\x03`。由于 ISIG 仍然开启，line discipline 把它转成 SIGINT，发给前台进程组，也就是 python3 和 less 两个进程。然而，两者都捕获了这个信号：less 只是重绘了屏幕，主端读到的最后几个字节仍然是 `(END)`；pydoc 在等待分页器时同样忽略了中断。`ps` 显示两个进程都还在前台。
8. <strong>t7，升级处理。</strong>harness 写入 `q`，less 输出 `ESC[?1049l` 离开备用屏幕、恢复终端设置后退出，python3 随之退出，bash 执行 `echo`，主端读到 `__DONE_1__0`，退出码为 0。如果写入 `q` 也无效，harness 只能关闭主端，内核向会话首进程 bash 发送 SIGHUP，再按进程组或 cgroup 清理残留进程，然后重建会话。

这条轨迹里的第 7 步值得单独强调。Ctrl-C 能否产生信号，取决于前台程序当时的 termios 设置，vim 这类程序会关闭 ISIG，自己处理 0x03；即使产生了信号，程序也可以捕获它，less 就是这样做的。因此，写入 `\x03` 只能作为第一级中断手段，而不能作为唯一的中断手段。

```mermaid
sequenceDiagram
  participant H as Harness (主端)
  participant L as line discipline
  participant B as bash
  participant P as python3 / less (前台进程组)
  H->>L: 写入 python3 -c 'help(len)' 和哨兵 echo __DONE_1__$?
  L->>B: 逐字节交给 readline (非规范模式)
  B->>B: tcsetattr 恢复规范模式, tcsetpgrp 切换前台组
  B->>P: fork + exec
  P->>L: less 进入原始模式, 输出 (END)
  L->>H: 屏幕字节 (含 ESC 序列)
  Note over H: 等不到哨兵, 超时
  H->>L: 写入 0x03
  L->>P: ISIG 开启, 向前台进程组发送 SIGINT
  Note over P: less 与 pydoc 都捕获 SIGINT, (END) 仍在
  H->>L: 写入 q
  P-->>B: less 与 python3 退出
  B->>L: 输出 __DONE_1__0 与提示符
  L->>H: 读到哨兵, 命令结束
```

## 九、几个我曾经以为对、其实错的理解

<strong>理解一：加了 `-y` 和 `--non-interactive`，命令就不会卡住。</strong>这些参数只覆盖程序作者预想到的提示。sudo、ssh、git 凭据询问读的是 `/dev/tty`，与标准输入无关。真正有效的兜底是让命令所在的会话没有控制终端，或者设置 `GIT_TERMINAL_PROMPT=0` 这类专门的变量，让这类询问直接失败。

<strong>理解二：不给终端，输出里就不会有转义序列。</strong>第六节的进度条实验说明，并非所有程序都检查 isatty。不分配终端能消除大部分装饰，但 harness 仍然需要在输出侧剥离 `\r` 和 ESC 序列。

<strong>理解三：Ctrl-C 等于杀掉当前命令。</strong>Ctrl-C 只是让 line discipline 向前台进程组发送 SIGINT。程序可以捕获或忽略它，进入原始模式的程序甚至可以让它不再产生信号；后台进程组也收不到它。它是一种请求，而不是一种保证。

<strong>理解四：关掉终端，里面的进程就都结束了。</strong>第三节的实验说明，关闭主端只能确定地让会话首进程收到 SIGHUP，其余进程是否结束取决于 shell 是否转发，以及进程是否忽略了 SIGHUP。`nohup`、`setsid`、`disown` 都能让进程在终端关闭后继续存活。

<strong>理解五：持久会话更像人在操作，所以对模型更友好。</strong>人在操作终端时，会看到续行提示符并补上引号，会看到 `(END)` 并按 `q`，会在 shell 意外退出后重新打开一个窗口。模型没有这块屏幕，也没有这些习惯。持久会话把这些隐性的人工处理全部变成了 harness 的显式责任，而 harness 往往只能通过超时去发现它们。

<strong>理解六：`\n` 写进去，`\n` 读出来。</strong>只要中间隔着 PTY，ONLCR 就会把输出的 `\n` 变成 `\r\n`，ICRNL 会把输入的 `\r` 变成 `\n`。按行切分 PTY 输出之前，需要先做换行符归一。

## 十、动手实验

本文所有实验都可以在一个 Debian 12 容器里复现。实验环境是 OrbStack 上的 Debian 12 容器，内核 7.2，aarch64。先准备镜像：

```bash
cat > Dockerfile <<'EOF'
FROM debian:bookworm
RUN apt-get update && apt-get install -y --no-install-recommends \
  procps psmisc util-linux bsdutils python3 less expect tmux
EOF
docker build -t linux-lab .
```

然后按下面的顺序做，每一步都对应前文的一个结论：

1. <strong>终端与管道。</strong>分别执行 `docker run --rm linux-lab bash -c 'tty; ls -l /proc/self/fd/1'` 和加 `-t` 的版本，再在加 `-t` 的版本里执行 `ls --color=auto -d / | cat -v` 和不带管道的版本，对比 isatty 对输出的影响，以及 `^M` 的来源。
2. <strong>termios。</strong>在 `docker run --rm -it linux-lab bash` 里执行 `stty -a`，找到 `intr`、`icanon`、`echo`、`onlcr`、`tostop`；再执行 `stty raw -echo; stty -a; stty sane`，观察标志位和换行的变化。
3. <strong>录制屏幕字节。</strong>`script -q -c 'ls --color=auto -d /etc /tmp' out.log && cat -v out.log`，辨认其中的 CSI 序列。
4. <strong>最小 PTY 驱动。</strong>把下面的脚本保存为 `driver.py`，用 `docker run --rm -v $PWD:/lab:ro linux-lab python3 /lab/driver.py` 运行。然后试着去掉正则里的 `(\d+)`，观察回显如何导致误判。

```python
import os, pty, re, select, time

def read_until(fd, pattern, timeout):
    buf, deadline = b"", time.monotonic() + timeout
    while time.monotonic() < deadline:
        r, _, _ = select.select([fd], [], [], 0.1)
        if r:
            try:
                chunk = os.read(fd, 4096)
            except OSError:          # 从端已关闭
                break
            if not chunk:
                break
            buf += chunk
            m = re.search(pattern, buf)
            if m:
                return buf, m
    return buf, None

pid, master = pty.fork()
if pid == 0:
    os.environ["PS1"] = "$ "
    os.execvp("bash", ["bash", "--norc", "--noprofile", "-i"])

N = 0
read_until(master, rb"\$ ", 2)

def run(cmd, timeout=3):
    global N; N += 1; marker = "__DONE_%d__" % N
    os.write(master, f"{cmd}; echo {marker}$?\n".encode())
    buf, m = read_until(master, (marker + r"(\d+)").encode(), timeout)
    return buf, (int(m.group(1)) if m else None)

for cmd in ["cd /tmp", "export FOO=bar", "pwd; echo $FOO", "false"]:
    out, code = run(cmd)
    print(repr(cmd), "exit=", code)
    print("   raw:", out[:160])
```

5. <strong>Ctrl-C 与前台进程组。</strong>在驱动里写入 `sleep 100\n`，用 `ps -o pid,pgid,sid,tpgid,stat,comm -e` 查看进程组，然后写入 `b"\x03"`，再执行 `echo $?`，应当得到 130。
6. <strong>分页器。</strong>把 TERM 设为 `xterm-256color`，写入 `python3 -c 'help(len)'\n`，确认读到 `(END)` 并在 `ps` 里看到 `pager`；写入 `\x03`，确认分页器仍在；再写入 `q`，然后改用 `PAGER=cat` 重试。把 TERM 改成 `dumb` 再试一次，观察分页器是否出现。
7. <strong>续行与 set -e。</strong>写入一条少一个引号的命令，确认读到 `> `；再写入 `set -e; false`，用 `os.waitpid` 确认 bash 已经退出。
8. <strong>SIGHUP。</strong>在会话里执行 `sleep 100 &`，然后关闭主端，分别在默认设置和 `trap '' HUP` 两种情况下观察 sleep 是否存活。

## 收尾

本篇的结论可以用一句话概括：终端是给人用的接口，Agent 借用它就要替人做完人原本会做的那些事。下一篇进入执行层的另一半问题，也就是当命令可以随意执行时，如何用 namespace、bubblewrap 和 socat 限制它能看到的文件和能访问的网络：[本地沙箱：用 bwrap 和 socat 关住 Agent](/posts/linux-sandbox-bwrap-socat/)。
