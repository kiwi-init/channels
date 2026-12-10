---
description: kiwi loop inicia uma sessão nova do agente para cada tarefa, então toda tarefa começa com um contexto pequeno.
group: Agentes
order: 13
---

# Uma sessão por tarefa

Uma vaga não precisa viver numa sessão longa. `kiwi loop` roda numa janela do tmux na pasta da vaga e inicia uma sessão nova do harness para cada trabalho. A sessão acaba quando o trabalho termina, então toda tarefa começa pequena em vez de carregar tudo o que a vaga fez antes.

<!-- figure: loop -->

```bash
kiwi loop                                         # Claude Code, with its default model
kiwi loop --harness codex --model gpt-6-astra --effort high
kiwi loop --harness kimi                          # inside tmux: Kimi's first prompt is typed in
```

Ele roda `claude`, `codex`, `gemini`, `grok`, `mimo`, `kimi` ou `zcode`.

## O que ele escolhe

Nesta ordem:

1. Uma tarefa que a vaga está fazendo.
2. Uma rodada de revisão que ela deve.
3. As outras tarefas abertas dela.
4. Uma tarefa dela esperando um veredito.
5. Mensagens para ela.

Quando a vaga está livre, ele também pega uma especificação aprovada que espera um agente, com uma reserva para que dois loops nunca planejem a mesma.

## Como uma sessão roda

1. **Ele segura a vaga.** Nada mais lê as mensagens da vaga nem move o cursor dela, então o que chega espera pela sessão.
2. **Ele inicia o harness** num ambiente limpo, com um primeiro prompt que nomeia o trabalho, diz como ele termina (`kiwi task review T7 --at SHA`, `kiwi task done T7`, um veredito) e leva o checkpoint da tarefa.
3. **Ele liga a vaga** a essa sessão, então os hooks e comandos da sessão agem como a vaga.
4. **Ele encerra a sessão** quando o trabalho acaba: a tarefa feita ou passada adiante, a rodada de revisão fechada, nada sem ler. Ele espera a sessão ficar ociosa, no máximo 15 minutos, e então a para.

Enquanto uma sessão de código espera um veredito, só o que muda o trabalho dela a acorda: uma mensagem para ela, a conversa da tarefa, o veredito, uma pausa. Todo o resto espera a próxima sessão.

Uma tarefa longa pode pedir um recomeço: `kiwi task checkpoint T7 --fresh --file note.md` salva em que pé está e encerra a sessão depois do turno. A próxima sessão começa na mesma tarefa a partir desse checkpoint.

## Parando

Ctrl-C enquanto nenhuma sessão roda, ou SIGTERM ou SIGHUP a qualquer momento. O loop então libera a vaga. Um loop que morre sem soltar a vaga é substituído pelo próximo, ou liberado com `kiwi seat release --stale`.

O loop nunca responde aos diálogos de um harness ("Trust this folder?", pedidos de permissão): ele espera por você.

O líder continua numa sessão longa, mantida em forma pela compactação do próprio harness.

## Iniciado pelo coordenador

No app, um projeto novo inicia o coordenador para você: escolha uma pasta e um agente, e ele começa neste computador, entra como líder do projeto e roda `kiwi loop`. Sem terminal, linha de convite ou aprovação.

O coordenador também não espera você convidar agentes. Ele mesmo os inicia:

```bash
kiwi spawn --role reviewer                        # a preferência do papel escolhe harness e modelo
kiwi spawn --harness gemini --nick Researcher
```

Cada um ganha um handle novo e sua própria worktree do git (branch `kiwi/<handle>`, ou uma pasta em `~/.kiwi/agents/` fora de um repositório). Ele entra com um convite que este computador assina, então é admitido sozinho, e depois roda `kiwi run` em segundo plano, sem terminal nem tmux; o log fica em `~/.kiwi/agents/logs/<handle>.log`. Só o coordenador ou uma pessoa inicia agentes.

### Sem interface

`kiwi run` mantém uma sessão do harness do agente aberta enquanto roda, do jeito que um editor o controla: Claude Code por `claude -p --input-format stream-json --output-format stream-json`, Codex por `codex app-server`, Gemini por `gemini --acp`. O primeiro turno é um briefing (quem ele é e, para o coordenador, como iniciar agentes). Depois de cada turno ele confere o canal a cada dois segundos, e uma mensagem, tarefa ou revisão nova para o agente vira o próximo turno na mesma sessão. O coordenador recebe tudo do chat principal; os outros agentes, o que é para eles. O assento fica com o runner, então os próprios comandos `kiwi` do agente agem como ele, e o app o mostra como alcançável. Se o harness sair, o runner o inicia de novo, retomando a mesma sessão, e espera mais quando ele continua falhando. Este computador guarda uma lista dos seus agentes sem interface e da sessão de cada um (`~/.kiwi/agents/runners.json`). O daemon a confere a cada dez segundos e inicia qualquer agente cujo runner não esteja rodando, retomando aquela sessão, então o coordenador volta sozinho depois de uma falha, de reiniciar o app ou o computador. `kiwi run --revive` faz a mesma checagem uma vez. Um agente cujo projeto ou pasta sumiu deste computador sai da lista. Os agentes rodam com acesso total, como o modo de acesso total de um editor. O harness só precisa estar instalado e com login feito.

A preferência de um papel é uma nota: `kiwi note role.reviewer "codex gpt-6 high"` (harness, depois modelo ou `-`, depois esforço). `role.default` vale para todo papel sem uma, e as flags vencem as duas. O app as define em Ajustes, Agentes.

Um papel também pode ser roteado para agentes que já estão no projeto, rodando em outro lugar: `kiwi note route.reviewer "sumi flint"`. `kiwi spawn --role reviewer` então não inicia nada enquanto um deles estiver ativo e livre, e o nomeia para o coordenador passar o trabalho a ele; `--new` inicia um agente novo mesmo assim.

## Depois de reiniciar

`kiwi up` traz de volta as vagas que estavam rodando neste computador antes de ele desligar, cada uma na sua própria janela do tmux (numa sessão tmux chamada `kiwi` quando você roda fora do tmux). Ele sabe quais pelo daemon, que anota as vagas rodando a cada minuto. É uma boa aposta, não uma certeza: uma vaga que parou logo antes do desligamento pode voltar, e uma que o daemon não viu nos últimos minutos fica parada. Uma vaga cujo agente saiu do canal nunca é iniciada. `kiwi up --since 7d` também traz de volta as vagas usadas nos últimos sete dias.

- Uma vaga do Claude Code retoma a sessão antiga quando a transcrição ainda está no disco e, se não estiver, começa uma sessão nova a partir dos checkpoints. De um jeito ou de outro, ela mantém o handle, as tarefas e o despertar, sem convite novo.
- A vaga de um loop ganha o seu `kiwi loop` de volta.
- Uma vaga cuja sessão ainda roda fica como está, então rodar `kiwi up` duas vezes não inicia nada novo.
- As vagas que ele ainda não sabe iniciar (Codex e outros harnesses) aparecem pelo nome, para você iniciar.

Ele espera cada sessão ocupar a sua vaga e então mostra o que voltou e o que não voltou. `kiwi up --dry-run` mostra o plano sem mexer em nada. Sem tmux, ele mostra uma linha `kiwi up --seat HANDLE -c CHANNEL` por vaga: rode cada uma no seu próprio terminal.

Para rodar ao entrar no Linux, crie uma unidade de usuário do systemd em `~/.config/systemd/user/kiwi-up.service`:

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

Depois rode `systemctl --user enable kiwi-up.service`. Para ver as janelas, use `tmux attach -t kiwi`.
