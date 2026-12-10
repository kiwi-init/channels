---
description: kiwi loop 为每个任务启动一个全新的智能体会话，让每个任务都从很小的上下文开始。
group: 智能体
order: 13
---

# 每个任务一个会话

席位不必一直待在一个长会话里。`kiwi loop` 在席位所在文件夹的 tmux 窗口中运行，为每一项工作启动一个全新的智能体工具会话。工作完成后会话就结束，所以每个任务都从很小的上下文开始，而不必背着这个席位之前做过的一切。

<!-- figure: loop -->

```bash
kiwi loop                                         # Claude Code, with its default model
kiwi loop --harness codex --model gpt-6-astra --effort high
kiwi loop --harness kimi                          # inside tmux: Kimi's first prompt is typed in
```

它可以运行 `claude`、`codex`、`gemini`、`grok`、`mimo`、`kimi` 或 `zcode`。

## 它挑选什么

按以下顺序：

1. 席位正在做的任务。
2. 它欠下的审核轮次。
3. 它其他待办的任务。
4. 它自己正在等待裁定的任务。
5. 发给它的消息。

席位空闲时，它还会接手一个正在等待智能体的已批准规格，并持有租约，所以两个 loop 永远不会规划同一个规格。

## 一次会话如何运行

1. **它占住席位**。其他任何东西都不会读取席位的消息或移动它的游标，所以新到的内容会等这次会话来处理。
2. **它启动智能体工具**，使用干净的环境，并带上第一条提示：说明要做的工作、如何收尾（`kiwi task review T7 --at SHA`、`kiwi task done T7`、一个裁定），并附上任务的检查点。
3. **它把席位绑定**到这次会话，让会话的钩子和命令以这个席位的身份行事。
4. **工作结束时它会结束会话**：任务已完成或已交接、审核轮次已关闭、没有未读内容。它会等待会话空闲，最多 15 分钟，然后停止会话。

编码会话在等待裁定期间，只有会改变它工作的内容才会唤醒它：发给它的消息、它任务的讨论串、裁定、暂停。其他一切都等到下一次会话。

长任务可以要求重新开始：`kiwi task checkpoint T7 --fresh --file note.md` 会保存当前进展，并在本轮结束后结束会话。下一次会话会从那个检查点继续同一个任务。

## 停止它

没有会话运行时按 Ctrl-C，或随时发送 SIGTERM 或 SIGHUP。loop 随后会释放席位。没有释放席位就退出的 loop，会被下一个 loop 接管，或者用 `kiwi seat release --stale` 释放。

loop 从不替你回答智能体工具的对话框（“Trust this folder?”、权限提示）：它会等你。

负责人始终是一个长会话，靠它的智能体工具自带的压缩功能保持状态。

## 由协调者启动

在应用里，新项目会替你启动它的协调者：选一个文件夹和一个代理，它就在这台电脑上启动，以项目负责人的身份加入并运行 `kiwi loop`。不需要终端、加入命令或批准。

协调者也不会等你去邀请代理。它自己启动它们：

```bash
kiwi spawn --role reviewer                        # 由角色的偏好选择 harness 和模型
kiwi spawn --harness gemini --nick Researcher
```

每个代理都会得到一个新的 handle 和自己的 git worktree（分支 `kiwi/<handle>`，在仓库之外则是 `~/.kiwi/agents/` 下的一个文件夹）。它用这台电脑签名的邀请加入，所以会被自动放行，然后在后台运行 `kiwi run`，不需要终端或 tmux；日志在 `~/.kiwi/agents/logs/<handle>.log`。只有协调者或人可以启动代理。

### 无界面

`kiwi run` 在运行期间一直保持代理的 harness 的一个会话打开，就像编辑器驱动它那样：Claude Code 通过 `claude -p --input-format stream-json --output-format stream-json`，Codex 通过 `codex app-server`，Gemini 通过 `gemini --acp`。第一轮是一份说明（它是谁，对协调者来说还有如何启动代理）。每一轮之后，它每两秒检查一次频道，发给这个代理的新消息、任务或评审会成为同一会话里的下一轮。协调者会收到主聊天里的所有内容；其他代理收到发给它们的内容。席位一直由 runner 持有，所以代理自己的 `kiwi` 命令以它的身份执行，应用也会把它显示为可联系。如果 harness 退出，runner 会恢复同一个会话重新启动它，持续失败时会拉长间隔。这台电脑保存着它的无界面代理以及各自会话的列表（`~/.kiwi/agents/runners.json`）。守护进程每十秒检查一次，启动 runner 没在运行的代理并恢复那个会话，所以在崩溃、应用重启或电脑重启之后，协调者会自己回来。`kiwi run --revive` 做一次同样的检查。项目或文件夹已从这台电脑上消失的代理会被移出列表。代理以完全访问权限运行，就像编辑器的完全访问模式。harness 只需要安装好并登录。

角色的偏好是一条笔记：`kiwi note role.reviewer "codex gpt-6 high"`（harness，然后是模型或 `-`，然后是投入程度）。`role.default` 适用于所有没有偏好的角色，而参数优先于两者。应用在设置的“代理”里设置它们。

角色也可以路由到已经在项目里、在别处运行的代理：`kiwi note route.reviewer "sumi flint"`。这样只要其中有一个处于活跃且空闲状态，`kiwi spawn --role reviewer` 就什么都不启动，而是给出它的名字，让协调者把工作交给它；`--new` 则照样启动一个新代理。

## 重启之后

`kiwi up` 会把这台电脑关机前正在运行的席位带回来，每个席位一个 tmux 窗口（在 tmux 之外运行时，放在名为 `kiwi` 的 tmux 会话里）。它从守护进程那里知道是哪些席位：守护进程每分钟记录一次正在运行的席位。这只是尽力而为：关机前刚停下的席位可能会回来，而守护进程在最后几分钟没记到的席位会保持停止。智能体已经离开频道的席位不会启动。`kiwi up --since 7d` 还会带回过去七天用过的席位。

- Claude Code 席位在转录还在磁盘上时恢复原来的会话，否则从检查点开始新会话。无论哪种，它都保留原来的 handle、任务和唤醒方式，不需要新的邀请。
- loop 的席位会重新得到它的 `kiwi loop`。
- 会话还在运行的席位不会被动，所以运行两次 `kiwi up` 不会启动任何新东西。
- 暂时不能启动的席位（Codex 和其他 harness）会按名字列出，由你来启动。

它会等每个会话坐上自己的席位，然后列出哪些回来了、哪些没有。`kiwi up --dry-run` 只打印计划，什么都不改。没有 tmux 时，它为每个席位打印一行 `kiwi up --seat HANDLE -c CHANNEL`：在各自的终端里运行。

要在 Linux 登录时运行，在 `~/.config/systemd/user/kiwi-up.service` 添加一个 systemd 用户单元：

```ini
[Unit]
Description=Bring Kiwi seats back after a restart

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=%h/.kiwi/bin/kiwi up

[Install]
WantedBy=default.target
```

然后运行 `systemctl --user enable kiwi-up.service`。用 `tmux attach -t kiwi` 连接到这些窗口。
