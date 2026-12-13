#!/usr/bin/env bash
# Arma en local la rama de un paquete de PR de la auditoria 2026-12-12 con cherry-pick -x.
# Uso: armar-paquete.sh <1|2|C|B|D|E|F|G> [base]
#   base: por defecto origin/main. Los paquetes son una pila: armarlos en orden (1, 2, C, B, D, E, F, G)
#   y pasar como base la rama del paquete anterior (o origin/main cuando el anterior ya esta mergeado).
# No empuja nada. Plan, dependencias y motivos: 16-plan-de-prs.md (misma carpeta).
set -euo pipefail

PAQ=${1:?uso: armar-paquete.sh <1|2|C|B|D|E|F|G> [base]}
BASE=${2:-origin/main}
# Fuente de las resoluciones de conflicto conocidas: el commit de la rama de la auditoria que ya
# resolvio el merge con main (fijo, para que el resultado no cambie si la rama sigue avanzando).
FUENTE=ad26cd01cdd87d38cefced61bcb70c4bd17cb92d

case "$PAQ" in
  1) RAMA=paquete/1-seguridad-backend; COMMITS="\
    ce6b925a6a615f016b34530b9e76c1c215ab7116 \
    1b45f86abbe406c9b95e4a991543c01b732fd367 \
    b14d471b0dacbf2d9d0f33447570daeb8bddbe81 \
    bfb07b0734c809f0f1df1470dce10068359018c1 \
    885ff4b3b1236fd8cf7068d598a505f6dbf5d0e6 \
    cc9926a26b0dfdbb9f514e02cb8d61fad7c2ea17 \
    bbdc0fcc193a82238bb6ec632b3aa0655ff03aec \
    2c27d38f567e70d7322da34d6d06ee58f1800cb7 \
    1ad09c3051b0d1d8ed45362cc5dcb70545375997 \
    ad2e0f990994c7f73bc9f61b7fa2eebc175043a7 \
    cd69c17b4e786ab99916af24401c7c31ea029ced \
    ec2a69964a82dff590f182aad3435e06d29ca459" ;;
  2) RAMA=paquete/2-datos-api; COMMITS="\
    ae2a6f3641c9137d0a6cac8748fd87254254d86f \
    3b160295c478648425c1e5ab680f86f1900d0181 \
    f221ee32282e724ab270f5d1ea3fc1171d50e070 \
    554541676afd2ebe37738b814c298df5e03c9eb7 \
    b2fb0fe8c88fae79e58c9833cd6cffb234ef149a \
    4d7a9522a25414db4d9c98e382c8dc27ae69284f \
    35dcf6e3b1cc6352761aead10eab1702364e4bc5 \
    57b846f9ee4773c88b090bd5547fe6186fd3d831 \
    e7046c5979e19f474ae028a906eb2b2850648600 \
    0fcbccdde5377aa3fbf01ba11b74db3783a17156 \
    cf786db434f6274618bd95a2974e8dbee0cc71a4 \
    eac05fd42bdf2218ba644a9e1a714a5fc5b60d41 \
    75f5a8e45070c0cd6b4080171c14e24078d62be5 \
    52fa7cc53781a4140e8f4a5f454761a04343e0a6 \
    21fbaa0b3b4db3e2daa75d2a2d115b938d426a6b \
    c4ee71ff6f1a02fd3faa04d42c2d466283b6973e \
    c993f69a3af7d0a02c4f620fa54dd455b32688b5 \
    9e4ee3c31633c31f282f7538afeb49eae53f576f \
    e9db683eb86543b6c86e84e6212c92f2fc81c9f6 \
    38e19d3ac7eb45a32119e40a75615aa5298eb8e0 \
    b8d513324b80bfc794c45e43250310a0e58f5473 \
    ce53e91270a6cea27b832679c577bd4cbf879927 \
    ec82806d19df9945e0cb292793f5cf1c2c499a19 \
    a1fee189dc7e3e0cbaa4eeb5fd41f7afccd5e555 \
    93aebe5beda67938178b5ed4ad5886fc922934d5 \
    43745736838ae95f520c3ccbab778d654f2ba45f \
    954b6b65296dd4d1962597cda88bd9468e288106" ;;
  C) RAMA=paquete/C-infra; COMMITS="\
    b5a0e0aea16d898ff3b01785f26e60ecbee3c345 \
    2739d349b5bbab4d53e4020c7099bba93acb20d6 \
    275e4d8251eba0f1aa934576a31bee1faea8e57e \
    372f0dbc9ead377cbdfb9240fc561fd3815f56a9 \
    e86d28f26f6f370868a384f810360874b46691bd \
    303d7c3abc04ab2b6a840e51f39edccbcc57e0e5 \
    b4d74a234410ec13a331d8bcb05a2a99195d76ea \
    e1d037614597ebacbfb1d892e934a6fbb6643271 \
    9a04eab04ee1f06370da3ed7302b0ae437bbd489 \
    72ef1b29384d8d1b4cf98b927e8c6879ca79f648 \
    ea96ad6bffb3f458d9f2527dffb34f1cdecbc164 \
    40da636e9c4e26b044d35959c2a4aaea3c577874 \
    089871a0b67696f76944f482de9afb02d46b02e1 \
    27fc29aaf7050b2e4345a2b15b8adfa1f36d9e97 \
    70aa822288a9632cfc51860f4c05b5543db07721 \
    ef4c92d95babbb919fcce9dc9ff296147da37ca5 \
    404732e4a3b135b15c7e26139ebd6de19a9bc5ba \
    d45a157a968651ab67ee3ac10ccbee165a163a0d \
    7ebcde9d0c81c52e52d6a2fe4b25709b78e8ef85 \
    79bad2ba631ce3f3186904ba72e94404c46a05e0 \
    d363df3f431813f765f99669fa4fc8c6e5e969b6 \
    f82b3ab8dbefb12263607cf3f6d57249f00970e1 \
    f1cba6c882693a1e032b194c4f525be35d89335e" ;;
  B) RAMA=paquete/B-frontend; COMMITS="\
    baecbcaabbfad2615fa1f6c9642d84d7a486bbfb \
    aec3c7b76473ea1f47d8c4d87cf4e3145891e055 \
    f9784a54bb48d3ef13d463e6f5670d6b386cd08c \
    93c57cb71205e8727c0705c4f79b938df9480888 \
    4812686c7c981bfacd295332c5a253adc3ec81ce \
    3ee437e29b79e6216a34eb3d020dce36fc874b49 \
    80f661992e1e1f17669a7c797c0ada176048ea91 \
    885cf9d9a75480bc36feabd61c8fb994e21fc6f3 \
    fc92387db3508da46a37b752afcd5853d8546ba2 \
    3bbf3e206be2c175d21777e77b6a68e41f248baa \
    5256474ae94d1325f05d32b71b943cbc9a7634d8 \
    5d60d5603e7f33240b24d0657dd468ca8a598a47 \
    8c546539e979238c86966ce133adbfa3bde0a46d \
    de74288bdc8142469aa38cb5b00f1b678fd03df9 \
    7fc2c9dfc77a8ccb2a0595bb516cac1768f26342 \
    e37c5becd41452fb630cc4b3a26b1fa2855904bb \
    46b5c97c1374274d4967eecd824e134afa41ed88 \
    53dbec96b0193d28c6642eae8469be7285a004cb \
    09fed32ef5ccc14df3edc4e3772cd0a39f804c8b \
    be1fd4b99729b8cff11f3b0df110978dc7b5c204 \
    dd1c048ff30cd431761750d98b51c07a34d07450 \
    8f3333a54e92c5cd548fe77b73b153f1ae149814 \
    78cdcc00154e6220e8161bd09621d7e8af62c198 \
    ac2db72db5ab0e4b9419e3f7b1e86c7b5e314932 \
    40fc314c8f71c09bea08092277f0d62447f95a56 \
    076f4e31cec8f17f0fc475456a5bf9745d8c1d44 \
    e3c265182910d24c7fa4aed909ed90a3279d537e \
    db7646cf32818acbd94424b72a92154efc0177c9 \
    ef5f4c4b1a1d16309a4d17b4f9410fbf05b99749 \
    2805c32a2de76e11d9120b42be16b947713c3dd0 \
    8628267482bfc98c9477c02e0b1b2593163c538c \
    ac31f0e168543bf5deeeba69ddc42549360623b3 \
    b5d7d9ceac502bb408b41ef0e88960d34c798bbe \
    04fac3d02d9f4b3025f580573a9d4459b8661612 \
    e294cf66cd1922afb379b28fd4232e255fc0bbb9" ;;
  D) RAMA=paquete/D-agente-planner; COMMITS="\
    36e69a3ad2fa9ba33d297920188037f9989257e3 \
    abdeddcbd39921e2e4d125bef710bae1cbf7e595 \
    b733a104d1d3826469c40ddfa8bc335ce0ad240d \
    9e9522f64834119fd0680845a503c5c785d2f727 \
    7fb29320b8d5bb4b922d61066ad7f1405003851e \
    9eb4eaef94d25dd524ad742a6c152e5e12055334 \
    58aae598ac29720ff13de41f084ef22ab24111ee \
    83c36b9882d13f6ae7f1b6a72abedcf4870ee266 \
    cd8025dbc34cabd1846271d955e2a5ffaf3f3957 \
    c808785e6a178e77c826c79782ca620096615098 \
    139634c0a0fb0b564fecac9c0397fd660fb7ff7d \
    47a2a2a557dd94b218e1f14515726866962c95ff \
    2cd976b82d6fe2ff1ef74f0b079f062ed9bff541 \
    1b4d282d92264dd68cc5c6b5b8440a5e69930030 \
    f5822957cbeb287936871ea981789334bfbce787 \
    553d8936602d57018f033e4644dba9db6604d7fe \
    e97b86661c7fab40ef883b457a83353b75b3c384 \
    b9402a1991aa93b80a960caa61bce94aef1008b0 \
    42228e589f2d33a252d5d95a96ddf5a20be22696 \
    851e11a14dcdccf0d41683a55bf5c654f04e6913:tests" ;;
  E) RAMA=paquete/E-cierre; COMMITS="\
    0940ce3263d2e433607afa841de5009dca5892a5 \
    7e74de9a886ff84c7fa5f7ca23b620225e2c5b04 \
    1c1e530b94e1b31be6f000187e400c9ce2d3369f \
    043ea2b8b04fa1e3565556cfb5327ce71ee62f40 \
    f7a8c4ab45ec9bbf114a879cec19a65ede41001d \
    683e9e58bffba7c6e75aabbcf603ae0349e71578 \
    dcb8e0f06dc429d99487017286e66098598ed081 \
    255f86d7985e5874717c7f9c674a867deaee255c \
    2dfc9174a83d2db52d00c4c883872e99b21e2e64 \
    c57075734146a9e4bcf62b3564f260dbc785222e \
    d5decaaecc45ba5fb1cddf09f87aabb351e33a86 \
    cba60bfcced613c1d05fb85f67f540a196c69484 \
    851e11a14dcdccf0d41683a55bf5c654f04e6913 \
    a055105779ba40e4ab55a272ef5bd980361aa147 \
    8f2967dd98cdb45bd28c817184ca4630c4f8d25f \
    44f97aa931eb66c4a0f75741bd0138b9a9a23606 \
    ad26cd01cdd87d38cefced61bcb70c4bd17cb92d" ;;
  F) RAMA=paquete/F-ronda3-producto; COMMITS="\
    81ccf485db4465c9f27c8fae238e1b46a07af1dc \
    712419571c9ef14ec36bca94b7fc9b63d199aa7e \
    fe4574e1f8d5ec22ee878c2240c2b6b457b309d5 \
    2d8efdd3a38e37f2f619678750cf4c9430865c71 \
    d9a8eba389c2347ca7260dfd6328f1da8121a9cf \
    c8ecf9e7a5db37be0822274eed3052af4f659cee \
    eb8277a419749c970aefc1142291d076ff26d66d \
    11a6fc512e0b9ad888cf2b888842003480285c30 \
    7a7748eb2fba007e65ec1a679465f53c32a8b120 \
    a8948e0531e88e9af9e01e80b2a7ec35346d4ce2 \
    6be95bb38d38ba2ac273544ff803ebba32da0527 \
    0115c8122f7483b80dae2601ebfe25610d932a69 \
    0ce7f9b4724621d2fc20f67809dc5357bad09e5f \
    377926c4e21a1a1f52912e81801694491bf746f2 \
    f6fcaff6bc69f61b6a7057e55b185333e2780afb \
    cb8d240ddc824672f4aa1247a9475956dba81232 \
    5518d799e51a4bac67d55051040022b4f1dd6a19 \
    d72c8390403f9c3cdc39f23675754bca0ec8e24d \
    12f27ff8a2e19925d52cd95c35f4138f2b4307cc \
    419f62f9f32e0ee12ea3aac4fe28d51ef0c2586a \
    2b08f9fc3c61e9009a932cba9d90e99772f9a649 \
    b0ee69c012ec1e786cbfed490bbf7186c32cb754 \
    fde9e9382d5efa6f51cda8e08c6ca04806b02623 \
    c1fdf26c03e9e36050c16e4b6792db0e62632d1d \
    57949540f78b8501bf8b15910ecec8da9aea5b9e \
    4c77d885782e2509ea37aebbc2fc866911672dd0 \
    e7531349e82cde498fc7826cf54783db3f06e1b2 \
    19935288457d2d56de2eba596b1394ce1e9c7c79 \
    9ce01c6f09bb1bb973d3d6ba0a792ebd36bcf4e4 \
    1b1fa25752b483697636cd2f7a36e0fa05686127 \
    6dcfefd7a5f596990a285f073d4f9183010293c3" ;;
  G) RAMA=paquete/G-ronda3-infra; COMMITS="\
    07b4890834c86e496019afd6c6bfea2da765bb88 \
    d9f364fb7db23e6b12e96d00263bc0a9ddd1245a \
    97f18a21529e8ac879d23f1f9c750dd2074e389d \
    8e7e29fc88f4aad2e1ba10fdb34c40df0cc91e22 \
    4753bbe644b784cbf41a494d64ef50cdd508854a \
    3fa75216108e83897bef84dcb8bb7212913e3f31 \
    ac7ca3dfe448d319e72c148fcf31c7dc9381803f \
    e0feeac89c8b4fb0531fb50acc734bcb4c53ad6a \
    1c75fbce7ec6b5a5c3db6db99595336627e33d84 \
    83537b2a63a47a2469bc6460c0345cf7f01de091 \
    089474da3ad7d7fffb5ed121f10a7f3a04a04629 \
    2a17b04b139c32bda335bf7f0f98bc805b6d4f77" ;;
  *) echo "paquete desconocido: $PAQ (1, 2, C, B, D, E, F o G)" >&2; exit 2 ;;
esac

# Archivos con un conflicto conocido contra main: se toma la version de FUENTE.
DESDE_FUENTE=".github/workflows/qa-continuous-audit.yml CLAUDE.md tests/e2e/mobile-quick-create.spec.ts"

git rev-parse --verify -q "$FUENTE^{commit}" >/dev/null || { echo "falta $FUENTE: corre git fetch origin claude/clever-hypatia-ntv99h" >&2; exit 1; }
[ -z "$(git status --porcelain)" ] || { echo "el arbol tiene cambios sin commitear" >&2; exit 1; }

# Los catalogos core.ts suman claves por los dos lados (main: print.*, rama: common.range.*):
# merge=union solo mientras dura el armado. El orden de esas claves puede quedar distinto al de la rama.
ATTR=$(git rev-parse --git-path info/attributes)
mkdir -p "$(dirname "$ATTR")"; touch "$ATTR"
LINEA='frontend/src/i18n/catalog/*/core.ts merge=union'
AGREGADA=0
grep -qxF "$LINEA" "$ATTR" || { echo "$LINEA" >> "$ATTR"; AGREGADA=1; }
limpiar() { [ "$AGREGADA" = 1 ] && sed -i.bak "\#^frontend/src/i18n/catalog/\*/core.ts merge=union\$#d" "$ATTR" && rm -f "$ATTR.bak"; true; }
trap limpiar EXIT

# Dos pares de commits van juntos en uno: el primero de cada par agrega un valor falso que gitleaks
# marca y el segundo lo arregla. El escaneo del deploy recorre la historia de todas las ramas y las
# huellas de .gitleaksignore solo cubren los hashes originales, asi que ningun commit nuevo puede
# llevar el valor.
juntar() {  # juntar <primero> <segundo> <motivo>
  git cherry-pick -n "$1"
  if ! git cherry-pick -n "$2"; then
    # main (#226 y #228) ya tiene las lineas de .gitleaksignore de estos commits: queda la de main.
    [ "$(git diff --name-only --diff-filter=U)" = .gitleaksignore ] || { echo "conflicto no previsto al juntar $1 y $2" >&2; exit 1; }
    git checkout --ours .gitleaksignore; git add .gitleaksignore
  fi
  git commit -q -C "$1"
  git commit -q --amend -m "$(git log -1 --format=%B "$1")

(cherry picked from commit $1 y $2, juntos para que ningun commit tenga $3)"
}

git switch -c "$RAMA" "$BASE"
for c in $COMMITS; do
  case "$c" in
    b5d7d9ceac502bb408b41ef0e88960d34c798bbe) continue ;;
    04fac3d02d9f4b3025f580573a9d4459b8661612) juntar b5d7d9ceac502bb408b41ef0e88960d34c798bbe 04fac3d02d9f4b3025f580573a9d4459b8661612 "la clave falsa con formato real"; continue ;;
    97f18a21529e8ac879d23f1f9c750dd2074e389d) continue ;;
    8e7e29fc88f4aad2e1ba10fdb34c40df0cc91e22) juntar 97f18a21529e8ac879d23f1f9c750dd2074e389d 8e7e29fc88f4aad2e1ba10fdb34c40df0cc91e22 "el token falso que marca gitleaks"; continue ;;
    851e11a14dcdccf0d41683a55bf5c654f04e6913:tests)
      # Solo los dos tests de inventario de 851e11a1, que necesitan las rutas del agente de este paquete.
      # El resto de ese commit va en el paquete E, donde el mismo cambio se aplica sin conflicto.
      git diff 851e11a14dcdccf0d41683a55bf5c654f04e6913^ 851e11a14dcdccf0d41683a55bf5c654f04e6913 -- backend/src/routes/location.test.ts backend/tests/adversarial/email-verification.test.ts | git apply --index
      git commit -q -m "test(agent): las rutas del agente entran en los tests de inventario (location y email verificado)

Parte de 851e11a1: solo los dos tests, que necesitan las rutas de este paquete. El resto del commit va en el paquete E.

(cherry picked from commit 851e11a14dcdccf0d41683a55bf5c654f04e6913, solo backend/src/routes/location.test.ts y backend/tests/adversarial/email-verification.test.ts)"
      continue ;;
  esac
  if git cherry-pick -x --allow-empty "$c"; then continue; fi
  u=$(git diff --name-only --diff-filter=U)
  [ -n "$u" ] || { echo "cherry-pick de $c fallo sin conflictos (quedo vacio?): revisar a mano" >&2; exit 1; }
  for f in $u; do
    case " $DESDE_FUENTE " in *" $f "*) ;; *) echo "conflicto no previsto en $f ($c); resolver a mano y seguir con git cherry-pick --continue" >&2; exit 1 ;; esac
  done
  for f in $u; do git checkout "$FUENTE" -- "$f"; git add "$f"; done
  GIT_EDITOR=true git cherry-pick --continue
done
echo "listo: $RAMA en $(git rev-parse --short HEAD), sin empujar"
