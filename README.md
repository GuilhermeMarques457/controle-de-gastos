# Meu dinheiro

Aplicação web simples para registrar despesas e entradas, acompanhar o orçamento por mês e importar as planilhas CSV.

## Desenvolvimento local

Crie um arquivo `.env` com as variáveis de configuração do Firebase e execute `npm run dev`. Acesse `http://localhost:4173`; abrir o `index.html` diretamente não carrega a configuração Firebase.

## Armazenamento

Os dados são armazenados no Cloud Firestore e separados por conta autenticada. Ative **Authentication > E-mail/senha**, crie uma conta de acesso, crie o banco Cloud Firestore e publique as regras de [firestore.rules](firestore.rules). No Netlify, configure FIREBASE_API_KEY, FIREBASE_AUTH_DOMAIN, FIREBASE_PROJECT_ID e FIREBASE_APP_ID no escopo **Functions**. FIREBASE_STORAGE_BUCKET e FIREBASE_MESSAGING_SENDER_ID são opcionais.

A configuração é entregue pela função netlify/functions/firebase-config.mjs. No primeiro acesso, se a conta ainda não tiver dados no Firestore, o app importa os dados locais deste navegador ou tenta recuperar o JSONBin legado configurado nele. Depois disso, o Firestore passa a ser a fonte de dados; os lançamentos continuam guardando uma cópia local neste navegador, e os demais dispositivos sincronizam com a mesma conta.

Para importar um JSONBin legado, mantenha o Bin ID e a chave já salvos no navegador em que o app antigo era usado. Entre na nova versão com a conta Firebase: se o Firestore estiver vazio, o registro do JSONBin será copiado automaticamente. Também é possível migrar a cópia local sem JSONBin.

Para importar um backup JSON/TXT manualmente, entre no app, abra **Configurações → Importar arquivo JSON** e selecione o arquivo. O app valida os lançamentos antes de gravar, adiciona os que ainda não existem e ignora IDs já presentes no Firebase.

## Importar CSV

Use o botão de importação no topo. São aceitos arquivos CSV e extratos PDF do Mercado Pago e do Nubank:

- As planilhas matriciais enviadas: uma linha por categoria e meses nas colunas, com seções **RECEITAS** e **DESPESAS** e o ano no título.
- Arquivos tabulares com colunas como `Data`, `Valor`, `Categoria`, `Tipo`, `Descrição` e `Observação`. `Data` e `Valor` são obrigatórias; a data pode estar em `DD/MM/AAAA` ou `AAAA-MM-DD`.

No extrato PDF do Mercado Pago, as movimentações são identificadas pelo ID da operação. Se o mesmo extrato ou um período sobreposto for importado novamente, os IDs já registrados são ignorados. No PDF do Nubank, cada movimentação recebe uma identificação calculada a partir da data, descrição, valor e ocorrência, para que reimportações e períodos sobrepostos não dupliquem lançamentos.

Para cada banco, o app guarda a data mais recente alcançada pela importação. Na próxima importação, considera os lançamentos dessa data e os posteriores; a data de corte é inclusiva para capturar novas movimentações lançadas no mesmo dia. Os IDs existentes evitam repetir o que já foi importado, sem substituir categorias ou descrições que você editou.

As movimentações sem categoria confirmada entram como **Indefinido** para revisão manual. No Mercado Pago, Pix recebido com o nome do titular da conta é categorizado como **Salário**. As linhas de rendimentos do extrato são somadas em uma única receita por importação.

Cada valor preenchido na matriz mensal vira um lançamento no primeiro dia daquele mês. As categorias encontradas são mantidas como aparecem na planilha, incluindo variações entre anos.

No formulário, as categorias sugeridas acompanham o tipo selecionado: despesas mostram categorias de despesa e receitas mostram categorias de entrada. Categorias importadas ou personalizadas aparecem no tipo em que foram usadas.

## Recursos

- Use **Esconder valores** acima do resumo para ocultar os valores financeiros na tela.
- No cadastro de uma movimentação, marque **Repetir todo mês, no dia 1** para criar os lançamentos dos meses seguintes automaticamente. O app completa meses em falta ao abrir e evita duplicar lançamentos. A data final é opcional; sem ela, a recorrência continua até ser desativada ou o lançamento recorrente ser excluído.

## Arquivos

- `index.html` — estrutura da página
- `styles.css` — identidade visual responsiva
- `app.js` — registros, gráficos, importação e persistência
