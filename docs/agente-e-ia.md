# Área Agente & IA

Página administrativa em `/nina/agente` (o endereço antigo `/nina/configuracoes`
redireciona para ela). Prepara, testa e publica a configuração da Nina. **Não liga
o atendimento automático**: as capacidades `automatic_replies_enabled` e
`appointment_actions_enabled` continuam fixas em `false`, e nada aqui envia
mensagem pelo WhatsApp ou mexe na agenda.

## Abas

- **Visão geral:** estado do atendimento automático (desligado), versão publicada,
  diferença do rascunho, horário de agora, skills e ações ativas, pendências e a
  conexão VetSoft (que ficava na página anterior).
- **Prompt central:** nome da assistente e da clínica e o prompt (até 40 mil
  caracteres). Mostra as regras fixas e o texto completo que a IA recebe.
- **Skills:** *conhecimentos* (título, quando usar, conteúdo, liga/desliga, ordem;
  até 30) e *ações*: encaminhar para a equipe (sempre ligada), informar valores
  (usa Procedimentos), propor agendamento, remarcação e cancelamento, cada uma com
  regras opcionais. Toda ação é só proposta.
- **Horários:** faixas por dia da semana (até três), datas especiais e o que fazer
  fora do horário: responder normalmente, mandar uma mensagem fixa sem IA ou não
  responder. Horário de Brasília.
- **Comportamento:** tom, emojis, tamanho das respostas, divisão em até três
  mensagens e espera antes de responder.
- **Simulador:** conversa digitada como se fosse um tutor, com a configuração em
  edição (mesmo sem salvar) ou a publicada, e data/hora simulada. Mostra resposta,
  skills usadas, proposta de ação (com aviso se cair fora do horário) e o horário.
- **Versões:** histórico das publicações; uma versão antiga volta como rascunho.

## Rascunho e versões

`nina_agent.config_draft` guarda um único rascunho com `revision`; salvar exige a
revisão que a tela carregou, então uma aba antiga não sobrescreve um colega (409
com o nome de quem salvou). `nina_agent.config_versions` guarda as versões
publicadas, com hash do conteúdo; o papel `nina_app` só lê e insere (RLS exige
conta de administração ativa na transação). Publicar exige o rascunho salvo e
diferente da última versão.

Na primeira abertura, a configuração recuperada do sistema anterior (`0007`) vira
a **versão 1** e o rascunho. Sem ela, o rascunho começa com valores padrão.

A validação fica em `server/src/agent-config.mjs`, usado pela API e pela tela:
campos exatos, limites, horários sem sobreposição, datas válidas e recusa de
textos com aparência de senha ou chave. A comparação ignora a ordem das chaves.

## Simulador e privacidade

O simulador envia ao Google Gemini (`gemini-3.5-flash-lite`, a mesma chave dos
Testes da Nina) o texto montado com: regras fixas, identidade, prompt, horários,
skills ativas, ações ativas e, com "informar valores", nome e valor dos
procedimentos ativos. Também vão as mensagens digitadas. A tela pede para não usar
dados reais de tutores. Limite compartilhado com os Testes da Nina: 3 por minuto e
10 por dia por administrador (20 por dia na clínica). Fora do horário, a regra da
clínica decide antes da IA (mensagem fixa ou silêncio, sem chamar o Gemini).

No ambiente local, `dev-local/api.mjs` usa uma **IA simulada**
(`simulatedGemini`), com chave sintética `dev-local-…`: nada sai da máquina e as
respostas começam com "(IA simulada)".

## Publicação

Ordem obrigatória (a API anterior não conhece a 0011 e ficaria fora do ar):

1. **Backup** do banco (`pg_dump -Fc`) e leitura integral do arquivo.
2. **API** (`nina-api`), aguardando `/readyz` 200. Ela aceita 10, 11 ou 12 migrações.
3. **Interface** (`nina-web`). A CSP passa a ter `blob:` (mídia) e `'self'` em
   `connect-src` (fontes do leitor de PDF).
4. **Mídia (0011), fechada:** `prepare-chat.mjs --media` (ensaio) e
   `--media --commit`. O envio continua fechado: `--media-write` é outra etapa.
5. **Área do agente (0012):** `prepare-agent-studio.mjs` (ensaio) e `--commit`.
   Recusa rodar antes da 0011.

O arquivo de aplicação é o ensaio com `COMMIT` na última linha. Os geradores não
se conectam ao banco; o SQL roda como `nina_owner` no banco `nina` e confere o
histórico e os checksums antes de mudar qualquer coisa.

**Volta**, na ordem inversa e só antes de voltar a uma API anterior:
`prepare-agent-studio.mjs --rollback --commit`, depois
`prepare-chat.mjs --media-rollback --commit`, depois a API antiga. A volta da 0012
apaga rascunho e versões; a configuração importada (0007) fica.

Os arquivos de 30/11/2026 ficaram em `publicacao.local/` (fora do Git), ensaiados
no PostgreSQL local a partir do mesmo estado da produção (10 migrações).
