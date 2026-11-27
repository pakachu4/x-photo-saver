/* Built-in idol names. Each member is [folder, ...words]; the folder name is also a word.
   A leading "!" marks a word that is also an ordinary word or very common name: it counts only
   when the post names the member's group, or as an exact hashtag (#가을).
   Latin words match whole words only; Hangul words match inside text so particles (카리나가) still match. */
const idolGroups = [
  {group: ['블랙핑크', 'blackpink', '블핑'], members: [
    ['지수', 'jisoo', '김지수'], ['제니', 'jennie', '김제니'],
    ['로제', 'rosé', '!rose', 'roseanne', '박채영'], ['리사', '!lisa', 'lalisa', '라리사']]},
  {group: ['에스파', 'aespa'], members: [
    ['카리나', 'karina', '유지민'], ['윈터', '!winter', '!김민정'],
    ['지젤', 'giselle'], ['닝닝', 'ningning']]},
  {group: ['뉴진스', 'newjeans'], members: [
    ['민지', 'minji', '!김민지'], ['!하니', 'hanni', '팜하니'], ['다니엘', 'danielle'],
    ['해린', 'haerin', '강해린'], ['혜인', 'hyein', '이혜인']]},
  {group: ['아이브', '#ive'], members: [
    ['안유진', '!유진', '!yujin'], ['!가을', '!gaeul', '김가을'], ['!레이', '!rei'],
    ['장원영', '원영', 'wonyoung'], ['!리즈', '!liz'], ['!이서', 'leeseo', '이현서']]},
  {group: ['르세라핌', 'lesserafim', 'le sserafim'], members: [
    ['김채원', '채원', 'chaewon'], ['사쿠라', '!sakura', '미야와키 사쿠라'],
    ['허윤진', '윤진', 'yunjin'], ['카즈하', 'kazuha'], ['홍은채', '은채', 'eunchae']]},
  {name: 'ITZY', group: ['itzy', '#있지'], members: [
    ['예지', 'yeji', '황예지'], ['!리아', '!lia', '최지수'], ['류진', 'ryujin', '신류진'],
    ['채령', 'chaeryeong', '이채령'], ['유나', '!yuna', '신유나']]},
  {group: ['트와이스', '#twice'], members: [
    ['나연', 'nayeon', '임나연'], ['정연', 'jeongyeon', '유정연'], ['모모', '!momo'],
    ['!사나', '!sana'], ['지효', 'jihyo', '박지효'], ['!미나', '!mina'],
    ['다현', 'dahyun', '김다현'], ['채영', 'chaeyoung', '손채영'], ['쯔위', 'tzuyu']]},
  {group: ['레드벨벳', 'redvelvet', 'red velvet'], members: [
    ['아이린', '!irene', '배주현'], ['!슬기', 'seulgi', '강슬기'], ['웬디', '!wendy', '손승완'],
    ['!조이', '!joy', '박수영'], ['!예리', 'yeri', '김예림']]},
  {group: ['여자아이들', '#아이들', 'gidle', '(g)i-dle', 'i-dle'], members: [
    ['!미연', 'miyeon', '조미연'], ['민니', '!minnie'], ['소연', 'soyeon', '전소연'],
    ['!우기', 'yuqi'], ['슈화', 'shuhua']]},
  {group: ['엔믹스', 'nmixx'], members: [
    ['릴리', '!lily'], ['해원', 'haewon'], ['설윤', 'sullyoon'], ['배이', '!bae'],
    ['!지우', '!jiwoo'], ['규진', 'kyujin']]},
  {group: ['베이비몬스터', 'babymonster', '베몬'], members: [
    ['루카', '!ruka'], ['파리타', 'pharita'], ['!아사', '!asa'], ['아현', 'ahyeon'],
    ['!라미', '!rami'], ['!로라', '!rora'], ['치키타', 'chiquita']]},
  {group: ['아일릿', 'illit'], members: [
    ['!윤아(아일릿)', '!윤아', '!yunah'], ['!민주', '!minju'], ['!모카', '!moka'],
    ['원희', 'wonhee'], ['이로하', 'iroha']]},
  {group: ['미야오', 'meovv'], members: [
    ['!수인', '!sooin'], ['가원', 'gawon'], ['안나', '!anna'], ['나린', 'narin'], ['엘라', '!ella']]},
  {group: ['키스오브라이프', 'kissoflife', 'kiss of life', '키오프'], members: [
    ['쥴리', '!julie'], ['나띠', '!natty'], ['!벨', '!belle'], ['!하늘', '!haneul']]},
  {group: ['소녀시대', 'snsd', 'girls generation', "girls' generation"], members: [
    ['!태연', 'taeyeon', '김태연'], ['윤아', 'yoona', '임윤아'], ['!수영', '최수영'],
    ['서현', 'seohyun'], ['티파니', '!tiffany'], ['!유리', '권유리'], ['효연', 'hyoyeon'],
    ['써니', '!sunny']]},
  {group: [], members: [['아이유', '!iu', '이지은']]}
];

if (typeof module !== 'undefined') module.exports = idolGroups;
