---
author: Duang
pubDatetime: 2026-12-12T18:00:00+08:00
title: Linux 学习笔记
featured: true
draft: false
tags:
  - Linux
description: Linux 学习笔记系列入口：Agent 执行一条命令时，底下的进程、终端、沙箱和容器分别在做什么。
---

标签：[Linux](/tags/Linux/)。

Coding Agent 能做的事最终都要落成一条命令。模型只负责说出要执行什么，真正启动进程、收集输出、在超时后清场、限制它能碰到的文件和网络的，是外面那层 harness，而 harness 的大部分代码都在和 Linux 打交道。这个系列是我从这个角度补 Linux 时边学边记的笔记：每篇先讲机制，再讲它在 Agent 执行层里对应的问题，最后给可以在容器里亲手跑的实验。

已写：

- [进程、文件描述符与缓冲：Agent 执行命令时到底发生了什么](/posts/linux-process-fd-buffering/)
- [终端与 PTY：持久 shell 还是每次快照](/posts/linux-tty-pty-shell/)
- [本地沙箱：用 bwrap 和 socat 关住 Agent](/posts/linux-sandbox-bwrap-socat/)
- [容器、微虚拟机与排障](/posts/linux-container-microvm-debug/)

系列共 4 篇：① 进程、文件描述符与缓冲　② 终端与 PTY　③ 本地沙箱：bwrap 与 socat　④ 容器、微虚拟机与排障

实验环境：文中命令默认在 Debian 12 容器里执行。Mac 上可以用 OrbStack 或 Docker Desktop 起一个 `docker run --rm -it --privileged debian:bookworm bash`，再按各篇开头装好工具。`--privileged` 只是为了在容器里继续创建 namespace 和挂载，不要在生产环境照抄。
