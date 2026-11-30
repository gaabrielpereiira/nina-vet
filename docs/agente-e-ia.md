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

## Publicação (quando for pedida)

1. Publicar a **API** primeiro: ela aceita a `0012_agent_studio.sql` como opcional
   no `/readyz` e, sem ela, a área mostra a página anterior (somente leitura).
2. Publicar a **interface** (a CSP não muda nesta etapa).
3. Com backup, aplicar a `0012` e `server/sql/agent-studio-role.sql` como
   `nina_owner`, com ensaio em ROLLBACK antes do COMMIT. O script de publicação
   no padrão dos demais (`prepare-*.mjs`) ainda não foi criado.

Para voltar a uma API anterior à 0012, basta a API: as tabelas novas ficam sem uso.
