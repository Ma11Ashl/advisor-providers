// ==UserScript==
// @name         Advisor — МТС, МГТС и Ростелеком
// @namespace    adviser-providers
// @version      1.0.126
// @match        https://adviser-new.101internet.ru/*
// @match        https://stage.adviser-new.101internet.ru/*
// @match        https://urmdf.ssl.mts.ru/new_order*
// @match        https://oao.mgts.ru/v1/*
// @match        https://oao.mgts.ru/step1*
// @match        https://oao.mgts.ru/step2*
// @match        https://oao.mgts.ru/step3*
// @match        https://oao.mgts.ru/step5*
// @match        https://oao.mgts.ru/step7*
// @match        https://eissd.rt.ru/order/phys/edit*
// @match        https://partnerweb.beeline.ru/ngapp*
// @grant        GM_setClipboard
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_registerMenuCommand
// @grant        GM_deleteValue
// @run-at       document-idle
// @noframes
// ==/UserScript==

(() => {
  'use strict';

  function cleanRtTariffTitle(title) {
    const clean = title.trim()
      .replace(/\s*[_;,]?\s+(?:мрф|макрорегион|филиал)(?=\s|:).*$/iu, '')
      .replace(/[_;]+.*$/u, '')
      .replace(/\s+с\s+\d{1,2}[./]\d{1,2}[./](?:\d{4}|\d{2}).*$/iu, '')
      .replace(/\s*\([^()]*\)\s*$/u, '')
      .trim();
    const [line, ...suffixes] = clean.split(/\.\s+/u);
    const variantPattern = /^(семейный|тест[\s‐‑–—-]*драйв(?:\s+\d+\.\d+)?|хит сезона(?:\s+[xх]*[smlсмл](?![\p{L}\d]))?)(?=$|[^\p{L}\d])/iu;
    const variant = suffixes.map(suffix => suffix.match(variantPattern)?.[0]).find(Boolean);
    return [line, variant?.replace(/тест[\s‐‑–—-]*драйв/iu, 'Тест-драйв')].filter(Boolean).join('. ');
  }

  function parseAddressFields(text) {
    const fields = new Map();
    for (const line of text.split(/[;\r\n]+/u)) {
      const match = line.match(/^[\s\\]*(регион|район|насел[её]нный пункт|город|улица|дом|корпус|блок|стр\.?|строение|квартира|кв\.?)\s*:\s*(.*?)\s*$/iu);
      if (!match) continue;

      const label = match[1].toLocaleLowerCase('ru').replace(/ё/gu, 'е').replace(/\.$/u, '');
      const aliases = { строение: 'стр', кв: 'квартира' };
      const key = aliases[label] ?? label;
      const value = /^пусто$/iu.test(match[2]) ? '' : match[2];
      if (fields.has(key) && fields.get(key) !== value) {
        throw new Error('В буфере найдены разные значения поля «' + key + '».');
      }
      fields.set(key, value);
    }

    return fields;
  }

  function normalizePhone(value) {
    const digits = value.replace(/\D/gu, '');
    if (digits.length === 10) return '+7' + digits;
    if (/^[78]\d{10}$/u.test(digits)) return '+7' + digits.slice(1);
    return '';
  }
  const orderNumberPattern = /^\d+-\d+$/u;


  const mgtsCommentPrefix = 'Условия МГТС: ';

  function countMgtsSimServices(entries) {
    const unique = new Map(entries.flatMap(entry => {
      const match = entry.match(/^№\s*(\d+)\.[^\S\r\n]*([^\r\n]+)/u);
      return match ? [[match[1], match[2].trim()]] : [];
    }));
    const names = [...unique.values()];
    return {
      names,
      explicitMnp: names.filter(name =>
        /(?:^|[\s(])(?:MNP|МНП)(?=$|[\s):])|перенос\s+номера/iu.test(name)).length,
      genericSims: names.filter(name => /^SIM[-\s]карта\s+МТС$/iu.test(name)).length,
    };
  }

  function buildMgtsComment(fields) {
    const formatPrice = value => value?.match(/^([\d\s]+(?:[,.]\d{1,2})?)\s*руб\.?$/iu)?.[1].trim();
    const tariff = fields.get('Тариф для Advisor');
    const tariffName = tariff?.replace(/^МТС\s+/iu, '').replace(/(\d+(?:[,.]\d+)?)$/u, '$1 Мбит/с')
      ?? fields.get('Пакет МГТС');
    const basePrice = formatPrice(fields.get('Абонплата за тариф'));
    const total = formatPrice(fields.get('Плата за услуги в месяц'));
    const describeEquipment = (name, mode, price) => {
      if (!mode) return '';
      const terms = { аренда: 'в аренду', покупка: 'покупка', рассрочка: 'в рассрочку' }[mode];
      if (!terms) return '';
      const amount = formatPrice(price);
      return name + ' ' + terms + (amount ? ' ' + amount + ' руб' + (mode === 'аренда' ? '/мес' : '') : '');
    };
    const pieces = [
      fields.get('Активация SIM и КИОН') === 'да' ? 'ПРОШУ ПРИ ПОДКЛЮЧЕНИИ АКТИВИРОВАТЬ СИМ-КАРТУ И КИОН' : '',
      tariffName,
      basePrice ? basePrice + ' руб/мес' : total ? 'Итого за услуги ' + total + ' руб/мес' : '',
      describeEquipment('Роутер', fields.get('Условия роутера'), fields.get('Цена роутера')),
      describeEquipment('ТВ-приставка', fields.get('Условия ТВ-приставки'), fields.get('Цена ТВ-приставки')),
    ].filter(Boolean);
    return pieces.length ? mgtsCommentPrefix + pieces.join('. ') + '.' : '';
  }


  function beeTitle(value, speed) {
    const name = value.replace(/^подписка\s+/iu,'').replace(/\s+/gu,' ').trim();
    const rate = String(speed).match(/\d+/u)?.[0];
    return rate && name.endsWith(' ' + rate) ? name.slice(0,-rate.length).trim() : name;
  }

  // Recheck as soon as the page changes. The timer covers value-only updates.
  function nextFormUpdate(ms = 50) {
    return new Promise(resolve => {
      if (typeof MutationObserver !== 'function' || !document.body) {
        setTimeout(resolve, ms);
        return;
      }
      const observer = new MutationObserver(() => {
        observer.disconnect();
        clearTimeout(timer);
        setTimeout(resolve, 0);
      });
      const timer = setTimeout(() => { observer.disconnect(); resolve(); }, ms);
      observer.observe(document.body, { childList: true, subtree: true, attributes: true,
        attributeFilter: ['disabled', 'aria-expanded', 'aria-disabled', 'hidden'] });
    });
  }

  const addressRegions = new Map([
    ["Москва", ["Москва", "Филиал по городу Москва"]],
    ["Филиал по городу Москва", ["Москва", "Филиал по городу Москва"]],
    ["Московская область", ["Московская область", "Филиал по Московской области"]],
    ["Филиал по Московской области", ["Московская область", "Филиал по Московской области"]],
    ["Балашиха", ["Московская область", "Филиал по Московской области"]],
    ["Санкт-Петербург", ["Санкт-Петербург", "Петербургский филиал"]],
    ["Петербургский филиал", ["Санкт-Петербург", "Петербургский филиал"]],
    ["Колпино", ["Санкт-Петербург", "Петербургский филиал"]],
    ["Ленинградская область", ["Ленинградская область", "Санкт-Петербургский и ЛО филиал"]],
    ["Санкт-Петербургский и ЛО филиал", ["Ленинградская область", "Санкт-Петербургский и ЛО филиал"]],
    ["Архангельская область", ["Архангельская область", "Архангельский филиал"]],
    ["Архангельский филиал", ["Архангельская область", "Архангельский филиал"]],
    ["Архангельск", ["Архангельская область", "Архангельский филиал"]],
    ["Вологодская область", ["Вологодская область", "Вологодский филиал"]],
    ["Вологодский филиал", ["Вологодская область", "Вологодский филиал"]],
    ["Вологда", ["Вологодская область", "Вологодский филиал"]],
    ["Калининградская область", ["Калининградская область", "Калининградский филиал"]],
    ["Калининградский филиал", ["Калининградская область", "Калининградский филиал"]],
    ["Калининград", ["Калининградская область", "Калининградский филиал"]],
    ["Республика Карелия", ["Республика Карелия", "Карельский филиал"]],
    ["Карельский филиал", ["Республика Карелия", "Карельский филиал"]],
    ["Петрозаводск", ["Республика Карелия", "Карельский филиал"]],
    ["Мурманская область", ["Мурманская область", "Мурманский филиал"]],
    ["Мурманский филиал", ["Мурманская область", "Мурманский филиал"]],
    ["Мурманск", ["Мурманская область", "Мурманский филиал"]],
    ["Новгородская область", ["Новгородская область", "Новгородский филиал"]],
    ["Новгородский филиал", ["Новгородская область", "Новгородский филиал"]],
    ["Новгород", ["Новгородская область", "Новгородский филиал"]],
    ["Великий Новгород", ["Новгородская область", "Новгородский филиал"]],
    ["Псковская область", ["Псковская область", "Псковский филиал"]],
    ["Псковский филиал", ["Псковская область", "Псковский филиал"]],
    ["Псков", ["Псковская область", "Псковский филиал"]],
    ["Республика Коми", ["Республика Коми", "Филиал в республике Коми"]],
    ["Филиал в республике Коми", ["Республика Коми", "Филиал в республике Коми"]],
    ["Сыктывкар", ["Республика Коми", "Филиал в республике Коми"]],
    ["Белгородская область", ["Белгородская область", "Белгородский филиал"]],
    ["Белгородский филиал", ["Белгородская область", "Белгородский филиал"]],
    ["Белгород", ["Белгородская область", "Белгородский филиал"]],
    ["Брянская область", ["Брянская область", "Брянский филиал"]],
    ["Брянский филиал", ["Брянская область", "Брянский филиал"]],
    ["Брянск", ["Брянская область", "Брянский филиал"]],
    ["Владимирская область", ["Владимирская область", "Владимирский филиал"]],
    ["Владимирский филиал", ["Владимирская область", "Владимирский филиал"]],
    ["Владимир", ["Владимирская область", "Владимирский филиал"]],
    ["Воронежская область", ["Воронежская область", "Воронежский филиал"]],
    ["Воронежский филиал", ["Воронежская область", "Воронежский филиал"]],
    ["Воронеж", ["Воронежская область", "Воронежский филиал"]],
    ["Ивановская область", ["Ивановская область", "Ивановский филиал"]],
    ["Ивановский филиал", ["Ивановская область", "Ивановский филиал"]],
    ["Иваново", ["Ивановская область", "Ивановский филиал"]],
    ["Калужская область", ["Калужская область", "Калужский филиал"]],
    ["Калужский филиал", ["Калужская область", "Калужский филиал"]],
    ["Калуга", ["Калужская область", "Калужский филиал"]],
    ["Костромская область", ["Костромская область", "Костромской филиал"]],
    ["Костромской филиал", ["Костромская область", "Костромской филиал"]],
    ["Кострома", ["Костромская область", "Костромской филиал"]],
    ["Курская область", ["Курская область", "Курский филиал"]],
    ["Курский филиал", ["Курская область", "Курский филиал"]],
    ["Курск", ["Курская область", "Курский филиал"]],
    ["Липецкая область", ["Липецкая область", "Липецкий филиал"]],
    ["Липецкий филиал", ["Липецкая область", "Липецкий филиал"]],
    ["Липецк", ["Липецкая область", "Липецкий филиал"]],
    ["Орловская область", ["Орловская область", "Орловский филиал"]],
    ["Орловский филиал", ["Орловская область", "Орловский филиал"]],
    ["Орел", ["Орловская область", "Орловский филиал"]],
    ["Рязанская область", ["Рязанская область", "Рязанский филиал"]],
    ["Рязанский филиал", ["Рязанская область", "Рязанский филиал"]],
    ["Рязань", ["Рязанская область", "Рязанский филиал"]],
    ["Смоленская область", ["Смоленская область", "Смоленский филиал"]],
    ["Смоленский филиал", ["Смоленская область", "Смоленский филиал"]],
    ["Смоленск", ["Смоленская область", "Смоленский филиал"]],
    ["Тамбовская область", ["Тамбовская область", "Тамбовский филиал"]],
    ["Тамбовский филиал", ["Тамбовская область", "Тамбовский филиал"]],
    ["Тамбов", ["Тамбовская область", "Тамбовский филиал"]],
    ["Тверская область", ["Тверская область", "Тверской филиал"]],
    ["Тверской филиал", ["Тверская область", "Тверской филиал"]],
    ["Тверь", ["Тверская область", "Тверской филиал"]],
    ["Тульская область", ["Тульская область", "Тульский филиал"]],
    ["Тульский филиал", ["Тульская область", "Тульский филиал"]],
    ["Тула", ["Тульская область", "Тульский филиал"]],
    ["Ярославская область", ["Ярославская область", "Ярославский филиал"]],
    ["Ярославский филиал", ["Ярославская область", "Ярославский филиал"]],
    ["Ярославль", ["Ярославская область", "Ярославский филиал"]],
    ["Амурская область", ["Амурская область", "Амурская обл."]],
    ["Амурская обл.", ["Амурская область", "Амурская обл."]],
    ["Благовещенск", ["Амурская область", "Амурская обл."]],
    ["Еврейская автономная область", ["Еврейская автономная область", "Еврейская АО"]],
    ["Еврейская АО", ["Еврейская автономная область", "Еврейская АО"]],
    ["Биробиджан", ["Еврейская автономная область", "Еврейская АО"]],
    ["Камчатский край", ["Камчатский край", "Камчатский край"]],
    ["Петропавловск-Камчатский", ["Камчатский край", "Камчатский край"]],
    ["Магаданская область", ["Магаданская область", "Магаданская обл."]],
    ["Магаданская обл.", ["Магаданская область", "Магаданская обл."]],
    ["Магадан", ["Магаданская область", "Магаданская обл."]],
    ["Приморский край", ["Приморский край", "Приморский край"]],
    ["Владивосток", ["Приморский край", "Приморский край"]],
    ["Республика Саха (Якутия)", ["Республика Саха (Якутия)", "Республика Саха (Якутия)"]],
    ["Якутск", ["Республика Саха (Якутия)", "Республика Саха (Якутия)"]],
    ["Сахалинская область", ["Сахалинская область", "Сахалинская обл."]],
    ["Сахалинская обл.", ["Сахалинская область", "Сахалинская обл."]],
    ["Южно-Сахалинск", ["Сахалинская область", "Сахалинская обл."]],
    ["Хабаровский край", ["Хабаровский край", "Хабаровский край"]],
    ["Хабаровск", ["Хабаровский край", "Хабаровский край"]],
    ["Чукотский автономный округ", ["Чукотский автономный округ", "Чукотский АО"]],
    ["Чукотский АО", ["Чукотский автономный округ", "Чукотский АО"]],
    ["Анадырь", ["Чукотский автономный округ", "Чукотский АО"]],
    ["Алтайский край", ["Алтайский край", "Алтайский край"]],
    ["Барнаул", ["Алтайский край", "Алтайский край"]],
    ["Забайкальский край", ["Забайкальский край", "Забайкальский край"]],
    ["Чита", ["Забайкальский край", "Забайкальский край"]],
    ["Иркутская область", ["Иркутская область", "Иркутская обл."]],
    ["Иркутская обл.", ["Иркутская область", "Иркутская обл."]],
    ["Иркутск", ["Иркутская область", "Иркутская обл."]],
    ["Кемеровская область", ["Кемеровская область", "Кемеровская обл."]],
    ["Кемеровская обл.", ["Кемеровская область", "Кемеровская обл."]],
    ["Кемерово", ["Кемеровская область", "Кемеровская обл."]],
    ["Красноярский край", ["Красноярский край", "Красноярский край"]],
    ["Красноярск", ["Красноярский край", "Красноярский край"]],
    ["Новосибирская область", ["Новосибирская область", "Новосибирская обл."]],
    ["Новосибирская обл.", ["Новосибирская область", "Новосибирская обл."]],
    ["Новосибирск", ["Новосибирская область", "Новосибирская обл."]],
    ["Омская область", ["Омская область", "Омская обл."]],
    ["Омская обл.", ["Омская область", "Омская обл."]],
    ["Омск", ["Омская область", "Омская обл."]],
    ["Республика Алтай", ["Республика Алтай", "Республика Алтай"]],
    ["Горно-Алтайск", ["Республика Алтай", "Республика Алтай"]],
    ["Республика Бурятия", ["Республика Бурятия", "Республика Бурятия"]],
    ["Улан-Удэ", ["Республика Бурятия", "Республика Бурятия"]],
    ["Республика Тыва (Тува)", ["Республика Тыва (Тува)", "Республика Тыва"]],
    ["Республика Тыва", ["Республика Тыва (Тува)", "Республика Тыва"]],
    ["Кызыл", ["Республика Тыва (Тува)", "Республика Тыва"]],
    ["Республика Хакасия", ["Республика Хакасия", "Республика Хакасия"]],
    ["Абакан", ["Республика Хакасия", "Республика Хакасия"]],
    ["Томская область", ["Томская область", "Томская обл."]],
    ["Томская обл.", ["Томская область", "Томская обл."]],
    ["Томск", ["Томская область", "Томская обл."]],
    ["Курганская область", ["Курганская область", "Курганская обл."]],
    ["Курганская обл.", ["Курганская область", "Курганская обл."]],
    ["Курган", ["Курганская область", "Курганская обл."]],
    ["Пермский край", ["Пермский край", "Пермский край"]],
    ["Пермь", ["Пермский край", "Пермский край"]],
    ["Свердловская область", ["Свердловская область", "Свердловская обл."]],
    ["Свердловская обл.", ["Свердловская область", "Свердловская обл."]],
    ["Екатеринбург", ["Свердловская область", "Свердловская обл."]],
    ["Тюменская область", ["Тюменская область", "Тюменская обл."]],
    ["Тюменская обл.", ["Тюменская область", "Тюменская обл."]],
    ["Тюмень", ["Тюменская область", "Тюменская обл."]],
    ["Ханты-Мансийский Автономный округ - Югра АО", ["Ханты-Мансийский Автономный округ - Югра АО", "Ханты-Мансийский АО — Югра"]],
    ["Ханты-Мансийский АО — Югра", ["Ханты-Мансийский Автономный округ - Югра АО", "Ханты-Мансийский АО — Югра"]],
    ["Ханты-Мансийск", ["Ханты-Мансийский Автономный округ - Югра АО", "Ханты-Мансийский АО — Югра"]],
    ["Челябинская область", ["Челябинская область", "Челябинская обл."]],
    ["Челябинская обл.", ["Челябинская область", "Челябинская обл."]],
    ["Челябинск", ["Челябинская область", "Челябинская обл."]],
    ["Ямало-Ненецкий АО", ["Ямало-Ненецкий АО", "Ямало-Ненецкий АО"]],
    ["Салехард", ["Ямало-Ненецкий АО", "Ямало-Ненецкий АО"]],
    ["Республика Башкортостан", ["Республика Башкортостан", "Башкортостан Республика филиал"]],
    ["Башкортостан Республика филиал", ["Республика Башкортостан", "Башкортостан Республика филиал"]],
    ["Уфа", ["Республика Башкортостан", "Башкортостан Республика филиал"]],
    ["Кировская область", ["Кировская область", "Кировский филиал"]],
    ["Кировский филиал", ["Кировская область", "Кировский филиал"]],
    ["Киров", ["Кировская область", "Кировский филиал"]],
    ["Республика Марий-Эл", ["Республика Марий-Эл", "Марий Эл Республика филиал"]],
    ["Марий Эл Республика филиал", ["Республика Марий-Эл", "Марий Эл Республика филиал"]],
    ["Йошкар-Ола", ["Республика Марий-Эл", "Марий Эл Республика филиал"]],
    ["Республика Мордовия", ["Республика Мордовия", "Мордовия Республика филиал"]],
    ["Мордовия Республика филиал", ["Республика Мордовия", "Мордовия Республика филиал"]],
    ["Саранск", ["Республика Мордовия", "Мордовия Республика филиал"]],
    ["Нижегородская область", ["Нижегородская область", "Нижегородский филиал"]],
    ["Нижегородский филиал", ["Нижегородская область", "Нижегородский филиал"]],
    ["Нижний Новгород", ["Нижегородская область", "Нижегородский филиал"]],
    ["Оренбургская область", ["Оренбургская область", "Оренбургский филиал"]],
    ["Оренбургский филиал", ["Оренбургская область", "Оренбургский филиал"]],
    ["Оренбург", ["Оренбургская область", "Оренбургский филиал"]],
    ["Пензенская область", ["Пензенская область", "Пензенский филиал"]],
    ["Пензенский филиал", ["Пензенская область", "Пензенский филиал"]],
    ["Пенза", ["Пензенская область", "Пензенский филиал"]],
    ["Самарская область", ["Самарская область", "Самарский филиал"]],
    ["Самарский филиал", ["Самарская область", "Самарский филиал"]],
    ["Самара", ["Самарская область", "Самарский филиал"]],
    ["Саратовская область", ["Саратовская область", "Саратовский филиал"]],
    ["Саратовский филиал", ["Саратовская область", "Саратовский филиал"]],
    ["Саратов", ["Саратовская область", "Саратовский филиал"]],
    ["Республика Татарстан", ["Республика Татарстан", "Татарстан Республика филиал"]],
    ["Татарстан Республика филиал", ["Республика Татарстан", "Татарстан Республика филиал"]],
    ["Казань", ["Республика Татарстан", "Татарстан Республика филиал"]],
    ["Республика Удмуртия", ["Республика Удмуртия", "Удмуртская Республика филиал"]],
    ["Удмуртская Республика филиал", ["Республика Удмуртия", "Удмуртская Республика филиал"]],
    ["Ижевск", ["Республика Удмуртия", "Удмуртская Республика филиал"]],
    ["Ульяновская область", ["Ульяновская область", "Ульяновский филиал"]],
    ["Ульяновский филиал", ["Ульяновская область", "Ульяновский филиал"]],
    ["Ульяновск", ["Ульяновская область", "Ульяновский филиал"]],
    ["Республика Чувашия", ["Республика Чувашия", "Чувашская Республика филиал"]],
    ["Чувашская Республика филиал", ["Республика Чувашия", "Чувашская Республика филиал"]],
    ["Чебоксары", ["Республика Чувашия", "Чувашская Республика филиал"]],
    ["Республика Адыгея", ["Республика Адыгея", "Адыгейский филиал"]],
    ["Адыгейский филиал", ["Республика Адыгея", "Адыгейский филиал"]],
    ["Майкоп", ["Республика Адыгея", "Адыгейский филиал"]],
    ["Астраханская область", ["Астраханская область", "Астраханский филиал"]],
    ["Астраханский филиал", ["Астраханская область", "Астраханский филиал"]],
    ["Астрахань", ["Астраханская область", "Астраханский филиал"]],
    ["Волгоградская область", ["Волгоградская область", "Волгоградский филиал"]],
    ["Волгоградский филиал", ["Волгоградская область", "Волгоградский филиал"]],
    ["Волгоград", ["Волгоградская область", "Волгоградский филиал"]],
    ["Республика Дагестан", ["Республика Дагестан", "Дагестанский филиал"]],
    ["Дагестанский филиал", ["Республика Дагестан", "Дагестанский филиал"]],
    ["Махачкала", ["Республика Дагестан", "Дагестанский филиал"]],
    ["Республика Ингушетия", ["Республика Ингушетия", "Ингушский филиал"]],
    ["Ингушский филиал", ["Республика Ингушетия", "Ингушский филиал"]],
    ["Магас", ["Республика Ингушетия", "Ингушский филиал"]],
    ["Республика Кабардино-Балкария", ["Республика Кабардино-Балкария", "Кабардино-Балкарский филиал"]],
    ["Кабардино-Балкарский филиал", ["Республика Кабардино-Балкария", "Кабардино-Балкарский филиал"]],
    ["Нальчик", ["Республика Кабардино-Балкария", "Кабардино-Балкарский филиал"]],
    ["Республика Калмыкия", ["Республика Калмыкия", "Калмыцкий филиал"]],
    ["Калмыцкий филиал", ["Республика Калмыкия", "Калмыцкий филиал"]],
    ["Элиста", ["Республика Калмыкия", "Калмыцкий филиал"]],
    ["Республика Карачаево-Черкессия", ["Республика Карачаево-Черкессия", "Карачаево-Черкесский филиал"]],
    ["Карачаево-Черкесский филиал", ["Республика Карачаево-Черкессия", "Карачаево-Черкесский филиал"]],
    ["Черкесск", ["Республика Карачаево-Черкессия", "Карачаево-Черкесский филиал"]],
    ["Краснодарский край", ["Краснодарский край", "Краснодарский филиал"]],
    ["Краснодарский филиал", ["Краснодарский край", "Краснодарский филиал"]],
    ["Краснодар", ["Краснодарский край", "Краснодарский филиал"]],
    ["Сочи", ["Краснодарский край", "Краснодарский филиал"]],
    ["Ростовская область", ["Ростовская область", "Ростовский филиал"]],
    ["Ростовский филиал", ["Ростовская область", "Ростовский филиал"]],
    ["Ростов-на-Дону", ["Ростовская область", "Ростовский филиал"]],
    ["Республика Северная Осетия (Алания)", ["Республика Северная Осетия (Алания)", "Северо-Осетинский филиал"]],
    ["Северо-Осетинский филиал", ["Республика Северная Осетия (Алания)", "Северо-Осетинский филиал"]],
    ["Владикавказ", ["Республика Северная Осетия (Алания)", "Северо-Осетинский филиал"]],
    ["Ставропольский край", ["Ставропольский край", "Ставропольский филиал"]],
    ["Ставропольский филиал", ["Ставропольский край", "Ставропольский филиал"]],
    ["Ставрополь", ["Ставропольский край", "Ставропольский филиал"]],
  ]);

  function mtsTariffSwitches(name) {
    const plan = name?.trim().toLocaleLowerCase('ru') ?? '';
    const included = /(?:^|[^\p{L}\p{N}])(?:отлично|супер|с\s+заботой)(?=$|[^\p{L}\p{N}])/u.test(plan);
    const tv = /(?:^|[^\p{L}\p{N}])тв(?=$|[^\p{L}\p{N}])/u.test(plan);
    const mobile = /(?:^|[^\p{L}\p{N}])риил(?=$|[^\p{L}\p{N}])/u.test(plan);
    const internetOnly = /(?:^|[^\p{L}\p{N}])хорошо(?=$|[^\p{L}\p{N}])/u.test(plan);
    if (!included && !tv && !mobile && !internetOnly) return;
    return { tv: included || tv, mobile: included || mobile };
  }

  const { hostname: host, pathname: path } = location;
  function start(name, run) {
    try {
      run();
    } catch (error) {
      console.error('[Advisor] Ошибка запуска модуля ' + name, error);
    }
  }

  if (host === 'partnerweb.beeline.ru' && path.startsWith('/ngapp') && document.body?.matches('body[ng-app=idmsApp]')) {
    start('beeline.js', () => {
  const all = (s,root=document) => [...root.querySelectorAll(s)];
  const txt = el => (el?.innerText || el?.textContent || '').replace(/\s+/gu,' ').trim();
  const visible = el => !!el?.getClientRects().length && getComputedStyle(el).visibility !== 'hidden';
  const key = s => s.toLowerCase().replace(/ё/gu,'е').replace(/[.,]/gu,'').trim();
  const find = (s,re,root) => all(s,root).find(el => visible(el) && re.test(txt(el)));
  const links = 'a,button,[ng-click]';
  const cityInput = () => document.querySelector('input[ng-model="obj.fil"][placeholder="Населенный пункт"]');
  function field(re) {
    return all('input,select,textarea').find(el => visible(el) && re.test([el.name,el.placeholder,el.getAttribute('ng-model'),txt(el.labels?.[0]),txt(el.previousElementSibling),...['.field','.grid__box'].map(sel=>txt(el.closest(sel)?.querySelector('label,.title,.field__title'))),txt(el.parentElement).length < 40 ? txt(el.parentElement) : ''].join(' ')));
  }
  const value = re => field(re)?.value?.trim() || '';
  const put = (input,val) => {
    input.focus();
    input.value = val;
    for (const type of ['input','change']) input.dispatchEvent(new Event(type,{bubbles:true}));
  };
  const panel = document.createElement('div');
  panel.style.cssText = 'position:fixed;right:16px;bottom:16px;z-index:99999;background:white;padding:10px;max-width:350px;box-shadow:0 2px 10px #0003;border-radius:8px;color:#222';
  const status = document.createElement('div');
  function say(message) { status.textContent = message; }
  function action(title,run) {
    const button = document.createElement('button');
    button.type='button';
    button.textContent=title;
    button.style.cssText='background:#ffd534;border:0;padding:8px;margin:3px;cursor:pointer;border-radius:5px';
    button.onclick=async () => {
      button.disabled=true;
      try { await run(); } catch(e) { say(e.message); } finally { button.disabled=false; }
    };
    panel.append(button);
    return button;
  }
  async function until(read,message,timeout=5000) {
    const end=Date.now()+timeout;
    do {
      const result=read();
      if(result) return result;
      await nextFormUpdate();
    } while(Date.now()<end);
    throw Error(message);
  }
  const streetType=/^(?:ул(?:ица)?|проспект|пр-?кт|пр-т|пл(?:ощадь)?|пер(?:еулок)?|б-р|бульвар|ш(?:оссе)?|проезд|наб(?:ережная)?|мкр)\.?$/iu;
  function streetParts(s) {
    const words=s.replace(/\([^)]*\)/gu,'').replace(/[‐‑–—]/gu,'-').trim().split(/\s+/u);
    const type=streetType.test(words.at(-1)) ? words.pop() : streetType.test(words[0]) ? words.shift() : '';
    return [key(words.join(' ')),key(type).replace(/^пр(?:-?кт|-т)$/u,'проспект').replace(/^ул$/u,'улица').replace(/^пл$/u,'площадь').replace(/^пер$/u,'переулок').replace(/^б-р$/u,'бульвар')];
  }
  async function address() {
    const started=performance.now();
    clearPending();
    const raw=await navigator.clipboard.readText();
    const data=parseAddressFields(raw);
    for(const part of raw.split(/[;\r\n]+/u)){
      const m=part.match(/^\s*(подъезд|этаж|домофон|код домофона|фио клиента|телефон клиента)\s*:\s*(.*?)\s*$/iu);
      if(m && m[2] && !/^пусто$/iu.test(m[2])) data.set(key(m[1]),m[2]);
    }
    const regionName=key(data.get('регион')||'');
    const district=key(data.get('район')||'').replace(/^(?:г|город|го|городской округ|р-н|район)\s+|\s+(?:р-н|район|го)$/gu,'');
    const area=/(?:^|\s)(?:область|обл|край|республика|респ|автономный округ|ао)(?:\s|$)/u.test(regionName);
    // Advisor can put a Moscow district in the locality field.
    const moscow=/^(?:(?:г|город)\s*)?москва$/u.test(regionName);
    let city=moscow ? 'москва' : key(data.get('населенный пункт') || data.get('город') || (area ? district : regionName || district)).replace(/^(г|город|п|пос|с) /u,'');
    const [street,type]=streetParts(data.get('улица')||'');
    // Keep the full name for comparison, shorten only the search query.
    const initialQuery=streetParts(street)[0] || street;
    const ordinal=/^(.+?) (\d+-(?:я|й|е|ая|ый|ой|ое))$/u;
    const canonical=name=>name.replace(/^им(?:ени)?\s+/u,'').replace(ordinal,'$2 $1');
    const matchesStreet=value=>{
      const [name,t]=streetParts(value);
      return canonical(name)===canonical(street) && (!t || !type || t===type);
    };
    const alternate=ordinal.test(initialQuery) ? canonical(initialQuery)
      : initialQuery.replace(/^(\d+-(?:я|й|е|ая|ый|ой|ое)) (.+)$/u,'$2 $1');
    const words=(data.get('улица')||'').trim().split(/\s+/u);
    if(streetType.test(words.at(-1))) words.pop();
    else if(streetType.test(words[0])) words.shift();
    const original=key(words.join(' '))===initialQuery ? words.join(' ') : initialQuery;
    const lastWord=original.split(' ').at(-1);
    const retry=alternate!==initialQuery ? alternate :
      (/^[а-яё-]{4,}$/iu.test(lastWord) ? lastWord : original);
    const queries=[original,retry,initialQuery];
    let query=initialQuery;
    const house=data.get('дом');
    const block=data.get('корпус')||data.get('блок')||'';
    if(area && !city) throw Error('В заявке нет города или района. Уточните населённый пункт.');
    if(!city || !street || !house) throw Error('Скопируйте адрес из Advisor.');
    const input=cityInput();
    const displayedCity=key(input?.value||'');
    const cityName=displayedCity.split(',').at(-1).trim().replace(/^(г|город|п|пос|с) /u,'');
    let chosenCity=cityName===city ? displayedCity : city;
    const streetField=()=>all('input[ng-model$=".streetPattern"]').find(visible);
    const houseField=()=>all('input[ng-model$=".filters.searchHouses"],input[placeholder="Дом"],input[ng-model$=".housePattern"]').find(visible);
    const old=houseField();
    const housePanel=()=>all('[ng-if$=".displayMode.houses"]').find(visible) || houseField();
    const originalPanel=housePanel();
    let panelAt=0;
    function renderingHouses(){
      const panel=housePanel();
      if(!panel || panel===originalPanel) { panelAt=0; return false; }
      // Angular may render the house list before filling its address heading.
      if(!panelAt) panelAt=Date.now();
      return Date.now()-panelAt<3000;
    }
    const loading=()=>all('[ng-if="checkaddressAbstractController.loading"]').some(visible);
    const sameCity=()=>[city,chosenCity].includes(key(cityInput()?.value||''));
    const deadline=Date.now()+25000;
    const resultLinks=()=>all('a[ng-click*="setStreetData"],a[href*="/checkaddress/city/"][href*="/street/"]').filter(visible);
    const previousLinks=new Set(resultLinks());
    function confirmedStreet() {
      const filter=houseField();
      if(loading()) return false;
      const houses=filter?.closest('[ng-if$=".displayMode.houses"]') || housePanel();
      if(!filter && !houses) return false;
      const cityLink=houses?.querySelector('a[ng-click*=".setCityData("]') ||
        all('a[ng-click*=".setCityData("],a[href*="search?cityPattern="]').find(visible);
      if(!cityLink) {
        if(!sameCity()) return false;
        return all('a.link').some(a=>{
          if(!visible(a) || key(txt(a))!==city) return false;
          const [name,t]=streetParts(txt(a.parentElement).slice(txt(a).length).replace(/^[,\s]+/u,''));
          return canonical(name)===canonical(street) && (!type || t===type);
        });
      }
      if(![chosenCity,city].includes(key(txt(cityLink)))) return false;
      // The selected street can be plain text or split between several spans.
      const row=cityLink.parentElement;
      const label=txt(row).slice(txt(cityLink).length).replace(/^[,\s]+/u,'');
      return [label,...all('span',row).filter(visible).map(txt)].some(value=>{
        const [name,t]=streetParts(value);
        return canonical(name)===canonical(street) && (!type || t===type);
      });
    }
    let requestedAt=0;
    let picked=confirmedStreet(), searches=0, readySince=0, previous, candidate, candidateSince=0;
    if(!picked) {
      say('Ищу город и улицу…');
      const menu=input.closest('.custom-combobox');
      const region=regionName.replace('московская область','мо').replace(' область',' обл');
      const fallback=regionName.replace(/^(?:г|город)\s+/u,'');
      const cities=[...new Set([city,fallback].filter(Boolean))];
      let choice;
      for(const name of cities) {
        if(name!==city) say('Ищу по региону «'+name+'»…');
        put(input,name);
        const end=Date.now()+(name===cities.at(-1) ? 5000 : 850);
        do {
          await nextFormUpdate();
          if(key(input.value)!==name) throw Error('Город изменён. Автопоиск остановлен.');
          const choices=all('li a',menu).filter(a=>visible(a) && key(txt(a).split(',').at(-1)).replace(/^(г|город|п|пос|с) /u,'')===name);
          const local=choices.filter(a=>region && key(txt(a)).startsWith(region+','));
          if(choices.length===1 || local.length===1) {
            choice=local[0] || choices[0];
            city=name;
            break;
          }
        } while(Date.now()<end);
        if(choice) break;
      }
      if(!choice) throw Error('Уточните город в списке Билайна.');
      chosenCity=key(txt(choice));
      if(confirmedStreet()) picked=true;
      else choice.click();
      say('Жду загрузки улиц города…');
    }
    let settlingUntil=0, expandedAt=0;
    while(!picked && Date.now()<deadline) {
      await nextFormUpdate(45);
      const current=streetField();
      const now=Date.now();
      if(confirmedStreet()) { picked=true; break; }
      if(renderingHouses() || loading() || !sameCity() || !current) {
        readySince=0;
        candidate=null;
        continue;
      }
      if(previous!==current || !readySince) {
        previous=current;
        readySince=now;
      }
      const links=resultLinks();
      // A pending route change can reset the input even when the correct results arrive.
      if(searches) {
        const matches=links.filter(a=>{
          const label=txt(a);
          if(/(?:^|[(_\s])дубль(?:$|[)_\s])/iu.test(label)) return false;
          const prefix=a.previousElementSibling;
          if(prefix?.matches('[ng-if*="selectedCity"]') && !key(txt(prefix)).endsWith(city)) return false;
          const [name,t]=streetParts(label.split(',').at(-1));
          return canonical(name)===canonical(street) && (!type || t===type);
        });
        if(matches.length===1) {
          if(candidate!==matches[0]) { candidate=matches[0]; candidateSince=now; }
          if(now-candidateSince<35) continue;
          candidate.click();
          picked=true;
          break;
        }
        candidate=null;
        const h=houseField();
        if(h && h!==old && !links.length && all('a.link').some(a=>{
          const [name,t]=streetParts(txt(a).split(',').at(-1));
          return visible(a) && canonical(name)===canonical(street) && (!type || type===t);
        })) { picked=true; break; }
        // Beeline can expand a short query before rendering the house table.
        if(current.value.trim() && key(current.value)!==key(query)) {
          if(!matchesStreet(current.value)) throw Error('Улица изменена. Автопоиск остановлен.');
          if(!expandedAt) expandedAt=now;
          if(now-expandedAt<4000) continue;
        } else expandedAt=0;
        const empty=!links.length && !h &&
          all('[ng-if*="streets"],[ng-show*="streets"],.grid__box').some(node=>
            visible(node) && node.childElementCount<2 && /^Улицы не найдены[.!]?$/iu.test(txt(node)));
        if(!links.length && !empty && current.value.trim()) continue;
        if(now-requestedAt<450 || now-readySince<150) continue;
        if(matches.length>1 || searches>=3 || settlingUntil) {
          // The city-wide list can stay visible while the house view is loading.
          if(!settlingUntil) {
            settlingUntil=now+4000;
            say('Жду список домов на улице «'+street+'»…');
          }
          if(now<settlingUntil) continue;
          throw Error('Выберите улицу «'+street+'» вручную. Точного однозначного совпадения нет.');
        }
      }
      // Changing city starts a separate search that clears streetPattern when it finishes.
      if(!searches) {
        const cityResults=links.some(link=>{
          const prefix=link.previousElementSibling;
          return prefix?.matches('[ng-if*="selectedCity"]')
            ? key(txt(prefix))===chosenCity
            : !previousLinks.has(link);
        });
        // Some cities do not return an initial list.
        if(now-readySince<(cityResults ? 0 : 360)) continue;
      }
      const search=all('button[ng-click$=".searchPattern()"]').find(visible);
      if(!search || search.disabled) continue;
      query=queries[searches % queries.length];
      say((searches ? 'Повторяю поиск' : 'Ищу улицу')+' «'+query+'»…');
      // Re-enter through a distinct value so Angular sees a change even after a stale search.
      if(searches && key(current.value)===key(query)) put(current,query.slice(0,-1));
      put(current,query);
      current.blur();
      const submitAt=Date.now()+(searches ? 100 : 40);
      while(Date.now()<submitAt && !confirmedStreet() && !renderingHouses()) {
        await nextFormUpdate(Math.max(1,submitAt-Date.now()));
      }
      if(confirmedStreet()) { picked=true; break; }
      if(renderingHouses()) continue;
      readySince=Date.now();
      if(current!==streetField() || key(current.value)!==key(query) || !sameCity() || loading() || !search.isConnected) continue;
      requestedAt=Date.now();
      searches++;
      search.click();
    }
    if(!picked) throw Error('За 25 секунд не удалось выбрать улицу «'+street+'». Проверьте список Билайна.');
    say('Ищу дом '+house+'…');
    const target=await until(()=>houseField(),'Улица выбрана. Выберите дом '+house+' вручную.',15000);
    const number=house+(block?' к '+block.replace(/^к(?:орпус)?\.?\s*/iu,''):'')+(data.get('стр')?' стр '+data.get('стр'):'');
    const compact=s=>s.toLowerCase().replace(/a/gu,'а').replace(/\s+/gu,'');
    function exactHouse() {
      const scope=houseField()?.closest('[ng-if$=".displayMode.houses"]') || document;
      const selector='tr td:first-child a,tr th:first-child a,a[ng-click*=".clickHouse("]';
      const matches=all(selector,scope).filter(a=>{
        if(!visible(a)) return false;
        const label=a.cloneNode(true);
        label.querySelectorAll('.ng-hide,[hidden]').forEach(el=>el.remove());
        return compact(label.textContent)===compact(number);
      });
      return matches.length===1 && matches[0];
    }
    // The full table often already contains the house. Filtering can rebuild its rows.
    let link=exactHouse();
    if(!link) {
      if(target.value) put(target,'');
      link=exactHouse();
    }
    if(!link) {
      put(target,house.match(/^\d+/u)?.[0] || house);
      link=await until(exactHouse,'Выберите дом '+number+' вручную.',12000);
    }
    const id=(link.getAttribute('href-dis') || link.href || '').match(/house_id\/(\d+)/u)?.[1];
    if(id){
      const [surname,name,...rest]=(data.get('фио клиента')||'').split(/\s+/u);
      sessionStorage.setItem(pendingKey,JSON.stringify({
        id,expires:Date.now()+600000,
        contact:{client_surname:surname,client_name:name,client_patrony:rest.join(' '),
          phone_number_1:normalizePhone(data.get('телефон клиента')||'')},
        fields:{flat:data.get('квартира')||'0',entrance:data.get('подъезд')||'0',
          floor:data.get('этаж')||'0',intercom_code:data.get('домофон')||data.get('код домофона')||'0'}
      }));
    }
    link.click();
    if(!id && data.get('квартира')) put(await until(()=>field(/flat|apartment|квартир/iu),'Введите квартиру вручную.'),data.get('квартира'));
    say('Дом найден за '+((performance.now()-started)/1000).toFixed(1)+' с. Подтвердите условия.');
    resumeAddress();
  }
  const pendingKey='advisor.beeline.pendingAddress';
  function clearPending(){ sessionStorage.removeItem(pendingKey); }
  let filling=false;
  async function resumeAddress(){
    const route=()=>location.hash.match(/^#!\/newaddress\/connect_ticket\/house_id\/(\d+)(?:[/?]|$)/u)?.[1];
    const id=route();
    if(!id || filling) return;
    const saved=sessionStorage.getItem(pendingKey);
    if(!saved) return;
    const pending=JSON.parse(saved);
    if(pending.id!==id || Date.now()>pending.expires) return clearPending();
    filling=true;
    const check=()=>all('button[ng-click="$abonCtrl.checkAddress()"]').find(visible);
    const read=name=>all('input[ng-model="$abonCtrl.data.'+name+'"]').find(visible);
    const entries=Object.entries(pending.fields);
    try {
      const message='Проверьте адрес вручную.';
      await until(()=>route()!==id || (check() && entries.every(([name])=>read(name))),message,15000);
      if(route()!==id || sessionStorage.getItem(pendingKey)!==saved) return;
      clearPending();
      for(const [name,val] of entries){
        const input=read(name);
        if(!input.value.trim()) put(input,val);
      }
      const contact=pending.contact || {};
      for(const [name,val] of Object.entries(contact)){
        const input=read(name);
        if(!val || !input || input.disabled || input.readOnly) continue;
        const blank=name==='phone_number_1' ? /^7?$/u.test(input.value.replace(/\D/gu,'')) : !input.value.trim();
        if(blank) put(input,name==='phone_number_1' ? val.slice(-10) : val);
      }
      const manual='Адрес заполнен. Проверьте ФИО и телефон, затем нажмите «Проверить» вручную.';
      if(!contact.phone_number_1 || !contact.client_surname || !contact.client_name) return say(manual);
      await nextFormUpdate(100);
      const button=await until(()=>route()!==id || (check()?.disabled===false && check()),message,4000);
      if(route()!==id) return;
      for(const [name,val] of Object.entries(contact)){
        if(!val) continue;
        const input=read(name);
        if(!input || input.classList.contains('ng-invalid') ||
          (name==='phone_number_1' ? normalizePhone(input.value) : input.value.trim())!==val) return say(manual);
      }
      if(!entries.every(([name,val])=>read(name)?.value.trim()===val)) throw Error(message);
      button.click();
      say('Адрес передан на проверку.');
    } catch(error){
      if(sessionStorage.getItem(pendingKey)===saved) clearPending();
      say(error.message);
    } finally { filling=false; }
  }
  window.addEventListener('hashchange',resumeAddress);
  resumeAddress();
  function subscriber() {
    const phone=all('check-phone').find(visible);
    if(phone) {
      const type=txt(phone.querySelector('[initby="$ctrl.selectedType"] .ui-selectmenu-text'));
      const mnp=/mnp|мнп/iu.test(type);
      if(/^доставка sim$/iu.test(type)) return {mnp:0};
      const checks=all('[ng-repeat*="chekInfo"]',phone).filter(visible);
      const result=phone.querySelector('[ng-show*="checkResult"] [ng-class*="phoneMNPInfo"]');
      const number=phone.querySelector('input[ng-model="$ctrl.phoneNum"]');
      const valid=number?.value.replace(/\D/gu,'').length>=10 && (mnp
        ? result && visible(result) && !result.matches('.color-red-dark,.color-red') && !!txt(result)
        : /абонент билайн/iu.test(type) && checks.length>0 &&
          checks.every(row=>row.querySelector('.color-green-dark[ng-class*="isResCheck"]')));
      return {mnp:Number(mnp),bad:valid?null:phone.querySelector('[select-simple]')||phone};
    }
    if(document.querySelector('check-phone')) return {};
    const label=find('label,span,div,strong,th',/^Тип абонента$/iu);
    if(!label) return {};
    let row=label.parentElement;
    while(row && row!==document.body && !row.querySelector('select,input,[role=combobox],.dropdown-toggle')) row=row.parentElement;
    if(!row || row===document.body) return {bad:label};
    const select=row.querySelector('select');
    const type=txt(select?.selectedOptions[0] || row.querySelector('.dropdown-toggle,[role=combobox]')) || row.querySelector('input')?.value || '';
    const mnp=/mnp|мнп/iu.test(type);
    if(/^доставка sim$/iu.test(type)) return {mnp:0};
    const group=row.parentElement;
    const success=find('.alert-success,.text-success,.success,[class*="success"],[ng-if*="Success"]',/успеш|проверен|соответствует|доступен/iu,group);
    const valid=(mnp || /абонент билайн/iu.test(type)) && success && !/не\s*(?:успеш|проверен|соответствует|доступен)/iu.test(txt(success)) && !all('.alert-danger,.error,.ng-invalid',group).some(visible);
    return {mnp:Number(mnp),bad:valid?null:row};
  }
  function collect() {
    const heading=find('div,span,h2,h3,h4,strong,b',/^Выбранные сервисы$/iu);
    if(!heading) return;
    let box=heading.parentElement;
    while(box && box!==document.body && !box.querySelector('tr')) box=box.parentElement;
    if(!box || box===document.body) return;
    const summary=all('tr[ng-repeat^="item in summary"],tr[ng-repeat^="item in one_time"]',box).filter(visible);
    const rows=summary.length?summary:all('tr',box).filter(visible);
    const line=re=>rows.find(r=>re.test(txt(r)));
    const speed=txt(line(/интернет.*\d+\s*мбит/iu)).match(/\d+\s*мбит\/с/iu)?.[0] || '';
    const mobile=line(/мобильный тариф/iu);
    const cards=all('[ng-repeat*="tariff" i],[ng-repeat*="offer" i],[ng-repeat*="package" i]');
    const selected=cards.filter(card=>visible(card) && card.querySelector('input:checked,.switch--on,[aria-checked=true]') && /мбит/iu.test(txt(card)));
    const card=selected.find(c=>!selected.some(other=>other!==c && c.contains(other)));
    const title=card && find('[ng-bind*="name" i],a.link,.link',/./u,card);
    const active=all('label[for^="bundle_"]').find(l=>visible(l) && (l.control?.checked || !l.classList.contains('title--normal')));
    const compact=txt(mobile?.cells[1]?.querySelector('span.ng-binding'));
    const full=beeTitle(txt(active),speed);
    const raw=(compact && /\s+(?:юг|север|восток|запад|центр|москва)$/iu.test(full) ? compact : full) || compact || txt(title) || txt((mobile || line(/тариф|интернет/iu))?.cells[1]).replace(/\s+[a-z]+\d+[a-z\d]*$/iu,'');
    const name=beeTitle(raw,speed);
    if(!name || /^\d+\s*мбит/iu.test(name)) return;
    function gear(re) {
      const equipment=line(re);
      if(!equipment) return 'Отказ';
      return /рассроч/iu.test(txt(equipment))?'рассрочка':/аренд/iu.test(txt(equipment))?'аренда':'покупка';
    }
    const tvBox=gear(/приставк|stb/iu);
    const abon=(name,fallback)=>document.querySelector('input[ng-model="$abonCtrl.data.'+name+'"]')?.value.trim() ?? value(fallback);
    const details={
      name:[abon('client_surname',/фамилия|lastname|surname/iu),abon('client_name',/(?:^|\s)имя|firstname/iu),abon('client_patrony',/отчество|middleName|patronym/iu)].filter(Boolean).join(' '),
      flat:abon('flat',/квартир|flat|apartment/iu),floor:abon('floor',/этаж|floor/iu),entrance:abon('entrance',/подъезд|entrance/iu),
      mnp:subscriber().mnp||0,router:gear(/роутер|маршрутизатор|router/iu),tvBox
    };
    const tag=txt(active?.closest('[ng-repeat^="bundle in "]')?.querySelector('[ng-if="bundle._data.usss_params.tag"]'));
    const minutes=tag.match(/(\d+)\s*мин/iu)?.[1];
    const gb=tag.match(/(\d+)(?:\s*\+\s*\d+)?\s*гб/iu)?.[1];
    return {source:'beeline-advisor',number:'',tariff:{name,speed,minutes,gb},details,switches:{mobile:!!mobile,tv:!!line(/кино[ ]?поиск|iptv|тв[- ]|приставк/iu)}};
  }
  const months='январь февраль март апрель май июнь июль август сентябрь октябрь ноябрь декабрь'.split(' ');
  const iso=(d,m,y)=>[y,String(m).padStart(2,'0'),String(d).padStart(2,'0')].join('-');
  function earliest() {
    const dates=[];
    for(const calendar of all('.schedules-calendar').filter(visible)) {
      const [month,year]=txt(calendar.querySelector('.schedules-calendar__caption')).toLowerCase().split(' ');
      const m=months.indexOf(month)+1;
      if(!m || !/^20\d\d$/u.test(year)) continue;
      for(const day of all('.schedules-calendar__day[ng-click*="close($day)"]',calendar)) {
        if(visible(day) && /^\d{1,2}$/u.test(txt(day)) && !day.matches('[aria-disabled=true]')) {
          dates.push(iso(txt(day),m,year));
        }
      }
    }
    if(dates.length) return dates.sort()[0];
    for(const table of all('table').filter(visible)) {
      const header=(txt(table.querySelector('caption'))+' '+txt(table.previousElementSibling)+' '+txt(table.querySelector('thead'))).toLowerCase().match(/([а-я]+)\s+(20\d\d)/u);
      if(!header || !months.includes(header[1])) continue;
      for(const cell of all('tbody td',table)) {
        if(!/^\d{1,2}$/u.test(txt(cell)) || /disabled|closed|busy|full|blocked|unavailable|other-month/iu.test(cell.className) ||
          cell.matches('[aria-disabled=true]') || cell.querySelector(':disabled,.disabled') || !cell.matches('[ng-click],:has(button,a,[ng-click])')) continue;
        const day=iso(txt(cell),months.indexOf(header[1])+1,header[2]);
        if(new Date(day+'T23:59:59').getTime()>=Date.now()) dates.push(day);
      }
    }
    return dates.sort()[0];
  }
  let order,orderUrl;
  function schedule() {
    if(!order) return;
    const first=earliest();
    if(first) order.details.earliest=first;
    const fieldDate=all('input[ng-model="schedule.date"]').find(visible);
    const date=(fieldDate?.value ?? value(/date|дат[ау]/iu)).trim().match(/^(\d\d)\.(\d\d)\.(\d{4})$/u);
    if(fieldDate) {
      delete order.details.selectedTime;
      if(!date) { delete order.details.selected; return; }
    }
    if(date) order.details.selected=iso(...date.slice(1));
    const interval=all(fieldDate ? '[ng-model="schedule.cell"] .ui-select-match-text' : 'select,input,.dropdown-toggle,[role=combobox]').filter(visible).map(x=>txt(x.selectedOptions?.[0])||x.value||txt(x)).find(x=>/^\d\d?:\d\d\s*[-–—]\s*\d\d?:\d\d$/u.test(x));
    if(interval) order.details.selectedTime=interval.replace(/\s*[-–—]\s*/u,'-');
  }
  function copy() {
    const data=order?.number ? order : collect() || order;
    if(!data) throw Error('Не удалось прочитать выбранный тариф.');
    GM_setClipboard(JSON.stringify(data));
    const {earliest:first,selected,selectedTime}=data.details;
    const format=d=>d.split('-').reverse().join('.');
    say(['Скопировано в Advisor '+(data.number?'№'+data.number:'без номера'),data.tariff.name+' '+data.tariff.speed,
      first && 'Ближайшая '+format(first),selected && 'Выбрана '+format(selected)+' '+(selectedTime||'')].filter(Boolean).join(' · '));
  }
  const paste=action('Вставить адрес',address);
  const exportButton=action('Скопировать в Advisor',()=>{schedule();copy();});
  panel.append(status);
  document.body.append(panel);
  document.addEventListener('click',event=>{
    if(order && event.target.closest('.schedules-calendar__day')) schedule();
    const button=event.target.closest('button,a,[role=button]');
    if(!button || !/^(Посчитать стоимость пакета|Назначить в график)$/iu.test(txt(button))) return;
    const {bad}=subscriber();
    if(bad) {
      event.preventDefault();
      event.stopImmediatePropagation();
      bad.style.outline='2px solid red';
      bad.scrollIntoView({block:'center'});
      setTimeout(()=>bad.style.removeProperty('outline'),6000);
      say('Выберите Тип абонента или осуществите проверку');
      return;
    }
    if(/^Посчитать/iu.test(txt(button))) return;
    if(!/Назначение в график/iu.test(txt(document.body)) && find('div,span,h2,h3,h4,strong,b',/^Выбранные сервисы$/iu)) order=collect();
    schedule();
    try { copy(); } catch(e) { say(e.message); }
  },true);
  function refresh() {
    paste.hidden=!cityInput();
    exportButton.hidden=!paste.hidden;
    if(cityInput()) { order=null; return; }
    if(order?.number && find('div,span,h2,h3,h4,strong,b',/^Выбранные сервисы$/iu) &&
       !find('.modal,.modal-content,[role=dialog],.popup',/создана заявка на подключение/iu) &&
       !/Назначение в график/iu.test(txt(document.body)) && location.href!==orderUrl) order=null;
    for(const label of all('label[for^="bundle_"]')) {
      const card=label.closest('[ng-repeat^="bundle in "]');
      if(card && /не\s*подкл\.?/iu.test(txt(label)) && !label.control?.checked) card.style.display='none';
    }
    for(const title of all('a.link,.link--dotted,[ng-bind*="name" i]')) {
      if(!visible(title) || !/не\s*подкл\.?$/iu.test(txt(title))) continue;
      const card=title.closest('[ng-repeat*="tariff" i],[ng-repeat*="offer" i],[ng-repeat*="package" i],tr');
      if(card) card.style.display='none';
    }
    if(!order) return;
    const dialog=find('.modal,.modal-content,[role=dialog],.popup',/создана заявка на подключение/iu);
    const id=txt(dialog).match(/создана заявка на подключение\s*№\s*(\d+)/iu)?.[1];
    if(id && !order.number) { orderUrl=location.href; order.number=id; copy(); }
    if(order.number) schedule();
    const error=find('.alert-danger,.alert-error,[role=alert],.error',/номер|sim|сим-карт|абонент|мнп|mnp/iu);
    if(error && status.textContent!==txt(error)) say(txt(error));
  }
  let queued=false;
  new MutationObserver(()=>{
    if(!queued) { queued=true; setTimeout(()=>{queued=false;refresh();},100); }
  }).observe(document.body,{subtree:true,childList:true,attributes:true,attributeFilter:['class']});
  refresh();
    });
  }

  if (host === 'adviser-new.101internet.ru' || host === 'stage.adviser-new.101internet.ru') {
    start('advisor.js', () => {
  function parseOrderClipboard(text) {
    const value = text.trim();
    if (/^Номер заявки МГТС:/u.test(value)) {
      const fields = new Map([...value.matchAll(/^([^:\r\n]+):[^\S\r\n]*([^\r\n]*)/gmu)]
        .map(([, label, field]) => [label, field.trim()]));
      const number = fields.get('Номер заявки МГТС');
      if (!/^\d+$/u.test(number ?? '')) return;
      const name = fields.get('Абонент');
      const mainPhone = normalizePhone(fields.get('Контактный номер телефона') ?? '');
      const readDate = label => fields.get(label)?.match(/^\d{4}-\d{2}-\d{2}(?=T)/u)?.[0];
      const earliest = readDate('Ближайший доступный интервал, начало');
      const selected = readDate('Выбранный интервал, начало');
      const slotTime = label => fields.get(label)?.match(/^\d{4}-\d{2}-\d{2}T(\d{2}):(\d{2})/u);
      const start = slotTime('Выбранный интервал, начало');
      const finish = slotTime('Выбранный интервал, окончание');
      const displayTime = ([, hours, minutes]) => minutes === '00' ? String(Number(hours)) : hours + ':' + minutes;
      const selectedTime = start && finish ? displayTime(start) + '-' + displayTime(finish) : '';
      const generatedComment = buildMgtsComment(fields);
      const comments = [fields.get('Комментарий к предзаказу'), fields.get('Комментарий к наряду')]
        .filter(Boolean);
      const comment = comments.map(value => generatedComment ? value.replace(generatedComment, '').trim() : value)
        .filter(Boolean).join('\n');
      const serviceBlock = value.split(/^Заявки АСРЗ:[^\S\r\n]*$/mu)[1] ?? '';
      const { names, explicitMnp, genericSims } = countMgtsSimServices(serviceBlock.split(/\r?\n/u));
      const mobile = names.some(name => /^(?:мобильная связь|sim[-\s]карта)/iu.test(name));
      const tv = names.some(name => /^(?:телевидение|тв[-\s]приставка)/iu.test(name));
      const internet = names.some(name => /^интернет(?:$|[\s(])/iu.test(name));
      const cameras = names.filter(name => /видеокамер/iu.test(name)).length;
      const exportedMnp = fields.get('Количество МНП');
      const mnp = /^\d+$/u.test(exportedMnp ?? '') ? Number(exportedMnp) : (explicitMnp || genericSims || undefined);
      const type = internet && tv ? (mobile ? 'Конвергент 3 в 1' : 'Интернет + ТВ') : '';
      return {
        provider: 'МГТС', number, type, tariffName: fields.get('Тариф для Advisor'),
        generatedComment,
        switches: { mobile: mobile || undefined, tv: tv || undefined },
        details: {
          name, mainPhone, earliest, selected, selectedTime, comment, cameras: cameras || undefined, mnp,
          router: fields.get('Условия роутера'), tvBox: fields.get('Условия ТВ-приставки'),
        },
      };
    }
    if (orderNumberPattern.test(value)) return { number: value };
    if (!value.startsWith('{')) return;

    let data;
    try {
      data = JSON.parse(value);
    } catch {
      return;
    }
    if (data?.source === 'beeline-advisor' && typeof data.number === 'string' &&
        /^\d*$/u.test(data.number) && typeof data.tariff?.name === 'string' && data.tariff.name &&
        data.details && data.switches) return { ...data, provider: 'билайн' };
    if (data?.source === 'rt-advisor' && typeof data.number === 'string' &&
        (/^\d+$/u.test(data.number) || (!data.number && typeof data.tariff?.name === 'string' && data.tariff.name.trim()))) {
      const details = data.details ?? {};
      return { provider: 'Ростелеком', number: data.number, tariff: data.tariff, switches: data.switches, details: {
        ...details,
        name: typeof details.name === 'string' ? details.name : '',
        phone: typeof details.phone === 'string' ? normalizePhone(details.phone) : '',
      } };
    }
    if (data?.source !== 'mts-advisor') return;

    const number = typeof data.number === 'string' ? data.number.trim() : '';
    if (number && !orderNumberPattern.test(number)) return;
    if (!number && !data.tariff?.name && !data.details) return;
    return { ...data, number };
  }

  function applyAdvisorSwitches(settings) {
    const captions = Array.from(document.querySelectorAll('p.MuiFormHelperText-root'));
    for (const [label, enabled] of [['ТВ', settings.tv], ['Моб. связь', settings.mobile]]) {
      if (enabled === undefined) continue;
      const caption = captions.find((element) => element.textContent.trim().replace(/\s+/gu, ' ') === label);
      const toggle = caption?.parentElement?.querySelector('input[type="checkbox"]');
      if (toggle && !toggle.disabled && toggle.checked !== enabled) toggle.click();
    }
  }

  function mergeAdvisorComment(previous, comment, number, provider) {
    const existing = previous.trimEnd();
    const numberLine = number ? 'Номер заявки ' + provider + ': ' + number : '';
    const withoutTrailingNumber = numberLine && existing.endsWith('\n' + numberLine)
      ? existing.slice(0, -numberLine.length - 1).trimEnd()
      : existing === numberLine ? '' : existing;
    const incoming = comment?.trim();
    const parts = [withoutTrailingNumber];

    if (incoming && withoutTrailingNumber !== incoming &&
        !withoutTrailingNumber.endsWith('\n' + incoming)) parts.push(incoming);
    if (numberLine && !withoutTrailingNumber.split(/\r?\n/u).some((line) => line.trim() === numberLine)) {
      parts.push(numberLine);
    }
    const merged = parts.filter(Boolean).join('\n');
    return merged === existing ? previous : merged;
  }

  function appendAdvisorComment(comment, number, path, provider = 'МТС', generatedComment = '', selectedTime = '') {
    const timePattern = /^\d{1,2}(?::\d{2})?-\d{1,2}(?::\d{2})?$/u;
    const slotLine = /^Время подключения: \d{1,2}(?::\d{2})?-\d{1,2}(?::\d{2})?$/u;
    const time = timePattern.test(selectedTime) ? selectedTime : '';
    if ((!comment && !number && !generatedComment && !time) || location.pathname !== path) return;
    const field = advisorField('Комментарий');
    if (!field || field.disabled || field.readOnly) return;
    let value = field.value;
    if (time) value = value.split(/\r?\n/u).filter(line => !slotLine.test(line)).join('\n');
    if (generatedComment) {
      const lines = value.split(/\r?\n/u);
      const index = lines.findIndex(line => line.startsWith(mgtsCommentPrefix));
      const manualMnp = index < 0 ? '' :
        lines[index].match(/(?:^|[\s,])((?:МНП|MNP)(?:$|[\s:].*))$/iu)?.[1];
      if (index >= 0) lines.splice(index, 1);
      value = mergeAdvisorComment(lines.join('\n'), comment, number, provider);
      value = [value, generatedComment + (manualMnp ? ' ' + manualMnp : '')].filter(Boolean).join('\n');
    } else {
      value = mergeAdvisorComment(value, comment, number, provider);
    }
    if (time) value = [value, 'Время подключения: ' + time].filter(Boolean).join('\n');
    if (value === field.value) return;
    const prototype = field instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(prototype, 'value').set.call(field, value);
    field.dispatchEvent(new Event('input', { bubbles: true }));
  }

  async function fillAdvisorDetails(details, path, { rtSwitches } = {}) {
    for (const [label, value] of [
      ['ФИО', details.name], ['Телефон', details.mainPhone], ['Телефон 2', details.phone],
      ['Ближайшая дата подключения', details.earliest], ['Фактическая дата подключения', details.selected],
    ]) {
      const field = advisorField(label);
      if (!value || !field || field.disabled || field.readOnly || location.pathname !== path) continue;
      if (field.value === value || (label === 'Телефон' && normalizePhone(field.value))) continue;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(field, value);
      field.dispatchEvent(new Event('input', { bubbles: true }));
    }

    const missing = [];
    for (const [label, value] of [
      ['Wi-Fi-роутер', details.router], ['ТВ-приставка', details.tvBox],
      ['МНП', details.mnp], ['Видеонаблюдение', details.cameras],
    ]) {
      const isTvBox = label === 'ТВ-приставка';
      if (isTvBox && rtSwitches?.tv === false) continue;
      const optionalRefusal = isTvBox && rtSwitches && /^отказ$/iu.test(String(value).trim());
      if (optionalRefusal) {
        const field = advisorField(label);
        if (!field || field.disabled || field.getAttribute('aria-disabled') === 'true') continue;
        await chooseAdvisorOption(label, String(value), path, { timeout: 1000 });
        continue;
      }
      if (value === null) {
        missing.push(label);
        continue;
      }
      if (value !== '' && value != null && location.pathname === path &&
          !await chooseAdvisorOption(label, String(value), path)) missing.push(label);
    }
    if (missing.length && location.pathname === path) window.alert('Проверьте поля вручную: ' + missing.join(', '));
  }

  function advisorField(name) {
    const direct = Array.from(document.querySelectorAll('input[aria-label]'))
      .find((input) => input.getAttribute('aria-label') === name);
    if (direct) return direct;
    const label = Array.from(document.querySelectorAll('label'))
      .find((element) => element.textContent.trim() === name);
    return label?.control ??
      label?.closest('.MuiFormControl-root')?.querySelector('[role="combobox"], input, textarea');
  }

  function rtTariffKey(name) {
    return name.toLocaleLowerCase('ru').replace(/ё/gu, 'е')
      .replace(/(?<![\p{L}\d])[xх]+[lsлс](?![\p{L}\d])/giu, size =>
        size.replace(/х/gu, 'x').replace(/л/gu, 'l').replace(/с/gu, 's'))
      .replace(/\s*\+\s*/gu, '+ ').replace(/[.‐‑–—-]+/gu, ' ').replace(/\s+/gu, ' ').trim();
  }

  function rtTariffRate(text) {
    const match = text.match(/(\d+(?:[.,]\d+)?)\s*(мбит|гбит)\s*\/?\s*с/iu);
    return match && Number(match[1].replace(',', '.')) * (/гбит/iu.test(match[2]) ? 1000 : 1);
  }

  function rtAdvisorPrice(text) {
    const value = text.match(/Цена\s*:\s*([\d\s]+(?:[.,]\d{1,2})?)/iu)?.[1];
    return value ? Number(value.replace(/\s/gu, '').replace(',', '.')) : undefined;
  }

  function chooseRtTariff(options, expected, speed, monthlyPrice) {
    const rate = rtTariffRate(speed);
    const name = option => option.textContent.split(/\s*\[/u)[0];
    const nameKey = title => rtTariffKey(rate ? title.replace(/(?<![\d.])\b\d{2,5}\b(?![\d.])/gu,
      value => Number(value) === rate ? '' : value) : title);
    const key = option => nameKey(name(option));
    const title = cleanRtTariffTitle(expected);
    const wanted = nameKey(title);
    const exact = options.filter(option => key(option) === wanted);
    const familyTitle = title.split(/\.\s+/u)[0];
    const family = familyTitle !== title ? nameKey(familyTitle) : '';
    const prefix = options.filter(option => {
      const candidate = key(option);
      return candidate && candidate !== family && wanted.startsWith(candidate + ' ') &&
        candidate.includes('тест драйв') === wanted.includes('тест драйв');
    });
    const longest = Math.max(0, ...prefix.map(option => key(option).length));
    const named = exact.length ? exact : prefix.filter(option => key(option).length === longest);
    const candidates = named.length || !family || !rate || /тест драйв/u.test(wanted)
      ? named : options.filter(option => key(option) === family);
    const bySpeed = rate ? candidates.filter(option => rtTariffRate(option.textContent) === rate) : candidates;
    const bestPrice = Number.isFinite(monthlyPrice)
      ? bySpeed.find(option => rtAdvisorPrice(option.textContent) === monthlyPrice)
      : undefined;
    return bestPrice ?? bySpeed[0] ?? candidates[0];
  }

  function pickBee(options, expected, speed, info) {
    const title = text => beeTitle(text.split('[')[0], speed).toLowerCase().replace(/[.\s]+/gu,' ').trim();
    const family = text => text.replace(/^bee\s+/u,'').split(' ')[0];
    const wanted = title(expected);
    const rate = rtTariffRate(speed);
    let first, best, score = -1;
    for (const option of options) {
      const text = option.textContent.trim();
      const name = title(text);
      if (!name || /^(?:[-–—]+|выберите|не выбран)|не\s*подкл/iu.test(name)) continue;
      first ??= option;
      if (rate && rtTariffRate(text) !== rate) continue;
      const rank = name === wanted ? 6 : family(name) === family(wanted) ? 3 : 0;
      if (!rank) continue;
      const points = rank + Number(!!info.minutes && text.match(/минуты\s*[-:]\s*(\d+)/iu)?.[1] === String(info.minutes))
        + Number(!!info.gb && text.match(/GB\s*[-:]\s*(\d+)/iu)?.[1] === String(info.gb));
      if (points > score) { best = option; score = points; }
    }
    info.fallback = !best && !!first;
    return best || first;
  }

  async function chooseAdvisorOption(label, expected, path, {
    beeInfo = {},
    chooseAlternative = false, waitForReload = false, speed = '', bee = false, rtTariff = false, monthlyPrice, timeout,
  } = {}) {
    const normalize = value => (bee ? beeTitle(value.split('[')[0], speed).replace(/[.\s]+/gu, '') : value).trim().toLocaleLowerCase('ru')
      .replace(/ё/gu, 'е').replace(/\s+/gu, ' ').split(' [')[0];
    const wanted = normalize(expected);
    const rate = value => value.match(/(?:скорость\s*:\s*)?(\d+)\s*(мбит|гбит)\s*\/\s*с/iu)?.slice(1).join(' ').toLowerCase();
    const expectedRate = rate(speed);
    const started = Date.now();
    let openAgainAt = 0;
    let clicked;
    let alternative;
    let typedIn;
    let lastRtOptions = [];
    const deadline = started + (timeout ?? (waitForReload ? 9000 : 6000));
    while (Date.now() < deadline && location.pathname === path) {
      const current = advisorField(label);
      if (!current || current.disabled || current.getAttribute('aria-disabled') === 'true') {
        await nextFormUpdate();
        continue;
      }
      const selectedText = current.selectedOptions?.[0]?.textContent ?? current.value ?? current.textContent;
      const selected = normalize(selectedText);
      const autocomplete = current.closest('.MuiAutocomplete-root');
      // MUI keeps the popup open for "No options" without exposing a listbox.
      const expanded = current.getAttribute('aria-expanded') === 'true' ||
        autocomplete?.classList.contains('Mui-expanded');
      if (chooseAlternative && current instanceof HTMLSelectElement) {
        const option = Array.from(current.options).find(item =>
          item.value && !item.disabled && normalize(item.textContent) !== wanted && item.value !== current.value);
        if (!option) return false;
        current.value = option.value;
        current.dispatchEvent(new Event('change', { bubbles: true }));
        return true;
      }
      if (chooseAlternative ? alternative && selected === alternative
        : rtTariff && clicked ? !expanded && rtTariffKey(selected) === rtTariffKey(normalize(clicked.textContent))
          : bee ? !!clicked && !expanded && selected === normalize(clicked.textContent)
          : selected === wanted && (!expectedRate || clicked || rate(selectedText) === expectedRate) &&
            (!rtTariff || typedIn !== current && (!Number.isFinite(monthlyPrice) || rtAdvisorPrice(selectedText) === monthlyPrice))) return true;
      const listId = current.getAttribute('aria-controls') || current.getAttribute('aria-owns') ||
        autocomplete?.getAttribute('aria-owns') ||
        (expanded && current.id ? current.id + '-listbox' : '');
      const list = listId ? document.getElementById(listId) : null;
      if (!bee && !rtTariff && !waitForReload && (label === 'Тариф' || label === 'Тип тарифа') &&
          expanded && !list && Date.now() - started >= 450 &&
          Array.from(document.querySelectorAll('.MuiAutocomplete-noOptions'))
            .some(message => message.getClientRects().length)) {
        autocomplete?.querySelector('.MuiAutocomplete-popupIndicator')?.click();
        current.blur();
        return false;
      }
      if (!list && !expanded && Date.now() >= openAgainAt) {
        openAgainAt = Date.now() + 300;
        current.focus();
        if (current instanceof HTMLSelectElement) {
          const option = Array.from(current.options).find(item => !item.disabled && normalize(item.textContent) === wanted);
          if (!option) return false;
          current.value = option.value;
          current.dispatchEvent(new Event('change', { bubbles: true }));
          return true;
        }
        const toggle = autocomplete?.querySelector('.MuiAutocomplete-popupIndicator');
        if (toggle) toggle.click();
        else if (current.matches('[role="combobox"], .MuiSelect-select')) {
          current.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }));
        }
      }
      const options = Array.from(list?.querySelectorAll('[role="option"]') ?? [])
        .filter(option => option.getAttribute('aria-disabled') !== 'true');
      if (rtTariff && options.length) lastRtOptions = options.map(option => option.textContent.trim());
      const matches = options.filter((option) => {
        const name = normalize(option.textContent);
        return chooseAlternative ? name && name !== wanted && name !== selected && !/^(?:[-–—]+|не выбран|выберите)/u.test(name)
          : name === wanted;
      });
      const bySpeed = expectedRate ? matches.find(option => rate(option.textContent) === expectedRate) : undefined;
      if (bee && (clicked || Date.now()-started < 400 || list?.getAttribute('aria-busy') === 'true')) {
        await nextFormUpdate();
        continue;
      }
      const option = bee ? pickBee(options, expected, speed, beeInfo) : rtTariff ? chooseRtTariff(options, expected, speed, monthlyPrice) : bySpeed ?? (chooseAlternative || matches.length === 1 &&
        (!expectedRate || !rate(matches[0].textContent)) || label === 'Тариф' && !expectedRate ? matches[0] : undefined);
      if (option && option !== clicked) {
        clicked = option;
        if (chooseAlternative) alternative = normalize(option.textContent);
        option.click();
      } else if (rtTariff && !option && !clicked && expanded && current instanceof HTMLInputElement &&
          typedIn !== current && Date.now() - started >= 350) {
        typedIn = current;
        const search = cleanRtTariffTitle(expected);
        if (current.value !== search) {
          const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
          current.focus();
          setValue.call(current, search);
          current.dispatchEvent(new Event('input', { bubbles: true }));
        }
      }
      await nextFormUpdate();
    }
    if (rtTariff && location.pathname === path) {
      const terms = rtTariffKey(expected).split(' ').slice(0, 2).join(' ');
      const related = lastRtOptions.filter(label => rtTariffKey(label).includes(terms));
      console.warn('[Advisor] Не выбран тариф РТ', {
        name: expected, speed, monthlyPrice, options: (related.length ? related : lastRtOptions).slice(0, 15),
        clicked: clicked?.textContent.trim(),
      });
    }
    return false;
  }

  async function chooseAdvisorTariff(provider, type, tariff, path, speed, monthlyPrice, beeInfo) {
    const providerLabel = 'Подключаемый провайдер';
    let providerSelected = await chooseAdvisorOption(providerLabel, provider, path);
    let typeSelected = false;
    let tariffSelected = false;
    for (let attempt = 0; providerSelected && location.pathname === path; attempt++) {
      const searchOptions = { waitForReload: attempt > 0, beeInfo };
      typeSelected = !type || await chooseAdvisorOption('Тип тарифа', type, path, searchOptions);
      tariffSelected = !tariff || (typeSelected &&
        await chooseAdvisorOption('Тариф', tariff, path, { ...searchOptions, speed, monthlyPrice, bee: provider === 'билайн', rtTariff: provider === 'Ростелеком' }));
      if ((typeSelected && tariffSelected) || !tariff || attempt === 2 || location.pathname !== path) break;

      if (provider === 'билайн') break;
      for (const label of ['Тариф', 'Тип тарифа']) {
        const field = advisorField(label);
        field?.closest('.MuiAutocomplete-root.Mui-expanded')?.querySelector('.MuiAutocomplete-popupIndicator')?.click();
        field?.blur();
      }
      const switched = await chooseAdvisorOption(providerLabel, provider, path, { chooseAlternative: true });
      providerSelected = await chooseAdvisorOption(providerLabel, provider, path);
      if (!switched) break;
    }
    return { providerSelected, typeSelected, tariffSelected };
  }

  const advisorUsageEmailKey = 'advisor-usage-email';
  const validAdvisorUsageEmail = value => /^[^\s@]+@(?:bestcallcenter\.ru|101internet\.ru)$/iu.test(value);

  function advisorUsageEmail() {
    return GM_getValue(advisorUsageEmailKey, '');
  }

  function recordAdvisorInsert() {
    const email = advisorUsageEmail();
    if (!validAdvisorUsageEmail(email)) return;
    const key = 'advisor-usage-insert:' + email;
    GM_setValue(key, GM_getValue(key, 0) + 1);
  }

  if (typeof GM_registerMenuCommand === 'function') {
    GM_registerMenuCommand('Advisor: регистрация для статистики', () => {
      const result = window.prompt(
        'Введите рабочую почту. Скрипт сохранит её и будет считать нажатия «Вставить данные заявки» в этом профиле. Пустое поле отключает учёт.',
        advisorUsageEmail(),
      );
      if (result === null) return;
      const email = result.trim().toLowerCase();
      if (email && !validAdvisorUsageEmail(email)) {
        window.alert('Укажите почту @bestcallcenter.ru или @101internet.ru.');
        return;
      }
      GM_setValue(advisorUsageEmailKey, email);
    });
    GM_registerMenuCommand('Advisor: число нажатий «Вставить»', () => {
      const email = advisorUsageEmail();
      window.alert(email ? email + '\nНажатий: ' + GM_getValue('advisor-usage-insert:' + email, 0)
        : 'Укажите рабочую почту через меню Tampermonkey.');
    });
  }

  function installAdvisorImport() {
    const importButtonId = 'mts-import-provider-order-number';

    function findField() {
      return advisorField('Номер заявки у провайдера');
    }

    function mount() {
      if (!location.pathname.startsWith('/orders/')) return;
      if (!document.getElementById('bee-copy-all')) mountBeeCopy();
      if (document.getElementById(importButtonId)) return;
      const field = findField();
      const container = field?.closest('.MuiFormControl-root') ?? field?.parentElement;
      if (!container || document.getElementById(importButtonId)) return;

      const button = document.createElement('button');
      button.type = 'button';
      button.id = importButtonId;
      button.textContent = 'Вставить данные заявки';
      button.style.cssText = 'margin:4px 0;padding:4px 8px;cursor:pointer';
      button.addEventListener('click', async () => {
        try {
          recordAdvisorInsert();
        } catch (error) {
          console.warn('[Advisor] Не удалось записать нажатие.', error);
        }
        const path = location.pathname;
        button.disabled = true;
        try {
          let clipboard;
          try {
            clipboard = await navigator.clipboard.readText();
          } catch {
            window.alert('Advisor не смог прочитать буфер обмена. Проверьте разрешение браузера.');
            return;
          }
          const payload = parseOrderClipboard(clipboard);
          if (!payload) {
            window.alert('В буфере нет данных заявки Билайна, МТС, МГТС или Ростелекома. Скопируйте заявку в кабинете провайдера.');
            return;
          }

          if (location.pathname !== path || !button.isConnected) return;
          const { number } = payload;
          if (number) {
            const input = findField();
            if (!input || input.disabled || input.readOnly) {
              window.alert('Поле номера заявки недоступно для редактирования.');
              return;
            }
            const previous = input.value.trim();
            if (previous && previous !== '0' && previous !== number &&
                !window.confirm('В карточке уже указан другой номер. Заменить его?')) return;

            const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
            setValue.call(input, number);
            input.dispatchEvent(new Event('input', { bubbles: true }));
          }

          if (payload.provider === 'билайн') {
            const { tariff, details, switches } = payload;
            const beeInfo = { minutes: tariff.minutes, gb: tariff.gb };
            const { providerSelected, tariffSelected } = await chooseAdvisorTariff(
              payload.provider, '', tariff.name, path, tariff.speed, undefined, beeInfo);
            if (location.pathname !== path) return;
            if (!providerSelected) {
              window.alert('Выберите провайдера «билайн» и повторите вставку.');
              return;
            }
            applyAdvisorSwitches(switches);
            fillBeeAddress(details);
            appendAdvisorComment(details.comment, number, path, 'Билайн', '', details.selectedTime);
            await fillAdvisorDetails(details, path, { rtSwitches: switches });
            if (tariffSelected && beeInfo.fallback && location.pathname === path) {
              window.alert('Совпадений нет. Выбран первый доступный тариф Билайна. Проверьте его перед сохранением.');
            } else if (!tariffSelected && location.pathname === path) {
              window.alert('Выберите вручную тариф «' + tariff.name + '» ' + (tariff.speed || ''));
            }
            return;
          }
          if (payload.provider === 'Ростелеком') {
            const commentPrice = payload.details.comment?.match(/^Стоимость:.*без акции\s+([\d\s]+(?:[.,]\d{1,2})?)\s*₽\/мес/mu)?.[1];
            const monthlyPrice = payload.tariff?.monthlyPrice ??
              (commentPrice ? Number(commentPrice.replace(/\s/gu, '').replace(',', '.')) : undefined);
            const providerSelected = await chooseAdvisorOption('Подключаемый провайдер', 'Ростелеком', path);
            if (location.pathname !== path) return;
            if (payload.switches) applyAdvisorSwitches(payload.switches);
            appendAdvisorComment(payload.details.comment, number, path, 'Ростелеком');
            await fillAdvisorDetails(payload.details, path, { rtSwitches: payload.switches ?? {} });
            const tariffSelected = !payload.tariff?.name || (providerSelected &&
              (await chooseAdvisorTariff('Ростелеком', '', payload.tariff.name, path,
                payload.tariff.speed, monthlyPrice)).tariffSelected);
            if (location.pathname === path) {
              if (!providerSelected) window.alert('Выберите вручную провайдера «Ростелеком».');
              else if (!tariffSelected) {
                const criteria = [payload.tariff.speed, Number.isFinite(monthlyPrice) ? monthlyPrice + ' ₽/мес без акции' : '']
                  .filter(Boolean).join(', ');
                window.alert('Не найдено подтверждённое совпадение тарифа «' + payload.tariff.name + '»' +
                  (criteria ? ' (' + criteria + ')' : '') + '. Выберите вариант вручную.');
              }
            }
            return;
          }

          if (payload.provider === 'МГТС') {
            const { providerSelected, typeSelected, tariffSelected } =
              await chooseAdvisorTariff('МТС', payload.type, payload.tariffName, path);
            if (location.pathname !== path) return;
            applyAdvisorSwitches(payload.switches);
            appendAdvisorComment(payload.details.comment, number, path, 'МГТС', payload.generatedComment,
              payload.details.selectedTime);
            await fillAdvisorDetails(payload.details, path);
            if (location.pathname === path) {
              if (!providerSelected) window.alert('Выберите вручную провайдера МТС.');
              else if (!typeSelected) window.alert('Выберите вручную тип тарифа «' + payload.type + '».');
              else if (!tariffSelected) window.alert('Выберите вручную тариф «' + payload.tariffName + '».');
            }
            return;
          }

          const tariff = payload?.tariff;
          const switches = mtsTariffSwitches(tariff?.name) ?? (payload?.details?.tvBox ? { tv: true } : undefined);
          if (!tariff?.name) {
            if (switches && location.pathname === path) applyAdvisorSwitches(switches);
            appendAdvisorComment(payload.details?.comment, number, path, 'МТС', '', payload.details?.selectedTime);
            if (payload?.details) await fillAdvisorDetails(payload.details, path);
            return;
          }
          const { tariffSelected } = await chooseAdvisorTariff('МТС', tariff.type, tariff.name, path);
          if (switches && location.pathname === path) applyAdvisorSwitches(switches);
          appendAdvisorComment(payload.details?.comment, number, path, 'МТС', '', payload.details?.selectedTime);
          if (payload.details) await fillAdvisorDetails(payload.details, path);
          if (!tariffSelected && location.pathname === path) {
            window.alert('Выберите тариф вручную: ' + tariff.name);
          }
        } catch (error) {
          console.error('[Advisor] Ошибка заполнения заявки.', error);
          window.alert('Advisor не смог заполнить заявку. Проверьте заполненные поля и повторите вставку.');
        } finally {
          button.disabled = false;
        }
      });
      container.after(button);
    }

    mount();
    new MutationObserver(mount).observe(document.documentElement, { childList: true, subtree: true });
  }


  function beeAddressCard() {
    const labels = [...document.querySelectorAll('label')].filter(x => /Оформить по этому адресу/i.test(x.textContent));
    const selected = labels.findIndex(x => x.querySelector('input:checked') || x.control?.checked);
    if (selected < 0) return;
    let box = [...document.querySelectorAll('label')].filter(x => /^Квартира/u.test(x.textContent.trim()))[selected];
    while (box && box !== document.body) {
      const fields = [...box.querySelectorAll('label')];
      if (fields.some(x => /^Подъезд/u.test(x.textContent.trim()))) {
        return name => fields.find(x => x.textContent.trim().startsWith(name))?.closest('.MuiFormControl-root')?.querySelector('input');
      }
      box = box.parentElement;
    }
  }

  function fillBeeAddress(details) {
    const get = beeAddressCard();
    if (!get) return window.alert('Отметьте адрес для переноса квартиры, этажа и подъезда.');
    for (const [label, val] of [['Квартира',details.flat],['Этаж',details.floor],['Подъезд',details.entrance]]) {
      const input = get(label);
      if (!val || !input || input.disabled || input.readOnly) continue;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,String(val));
      input.dispatchEvent(new Event('input',{bubbles:true}));
    }
  }

  function mountBeeCopy() {
    const anchor = [...document.querySelectorAll('label')].find(x => /Оформить по этому адресу/i.test(x.textContent));
    if (!anchor || document.getElementById('bee-copy-all')) return;
    const button = document.createElement('button');
    button.type = 'button';
    button.id = 'bee-copy-all';
    button.textContent = 'Копировать всё';
    button.style.cssText = 'background:#187337;color:white;padding:8px 12px;border:none;border-radius:4px;cursor:pointer';
    button.onclick = () => {
      const original = [...document.querySelectorAll('button,[role=button]')].find(x =>
        x !== button && /^копировать вс[её]$/iu.test(x.textContent.trim()));
      if (original && !original.disabled) return original.click();
      const get = beeAddressCard();
      if (!get) return window.alert('Отметьте «Оформить по этому адресу».');
      const keys = ['Регион','Населённый пункт','Улица','Дом','Блок','Подъезд','Этаж','Квартира'];
      if (!get('Дом')?.value) return window.alert('Проверьте выбранный адрес.');
      GM_setClipboard(keys.map(k => k + ': ' + (get(k)?.value || 'пусто')).join(';\n'));
    };
    anchor.after(button);
  }

  installAdvisorImport();
    });
  }

  if (host === 'urmdf.ssl.mts.ru' && path.startsWith('/new_order')) {
    start('mts.js', () => {
  let pendingTariff;
  let pendingDetails;
  let closingResultButton;
  const copyingResultButtons = new WeakMap();
  window.addEventListener('click', copyProviderOrderNumber, true);

  function copyOrderData(tariff, number = '', details = pendingDetails ?? readMtsDetails(), onCopied) {
    const data = tariff || details
      ? JSON.stringify({ source: 'mts-advisor', number, tariff, details })
      : number;
    if (data) GM_setClipboard(data, 'text', onCopied);
  }

  function mountMtsCopyButtons() {
    const submit = Array.from(document.querySelectorAll(
      '[data-testid="order-controls-make-order"], [data-testid="web-order-controls-submit"]',
    )).find((button) => button.getClientRects().length);
    const result = document.querySelector('[data-testid="order-result-go-home"]');

    if (!result && submit && document.querySelector('[data-testid="order-comment-calculator-comment"]')) {
      addCopyButton(submit, 'mts-copy-step-three', 'Скопировать данные заявки', (copied) => {
        const tariff = readMtsTariff();
        const details = readMtsDetails();
        if (tariff || details) copyOrderData(tariff, '', details, copied);
        else window.alert('МТС: не удалось прочитать тариф и скорость.');
      });
    }
    if (result) {
      addCopyButton(result, 'mts-copy-order-result', 'Скопировать данные и номер', (copied) => {
        const number = document.querySelector('[data-testid="order-result-id"]')?.textContent.trim();
        if (number && orderNumberPattern.test(number)) copyOrderData(pendingTariff ?? readMtsTariff(), number, undefined, copied);
      });
    }
  }

  function addCopyButton(anchor, id, label, action) {
    if (document.getElementById(id)) return;
    const button = document.createElement('button');
    button.type = 'button';
    button.id = id;
    button.textContent = label;
    button.style.cssText = 'margin:4px;padding:4px 8px;cursor:pointer';
    button.addEventListener('click', (event) => {
      event.stopPropagation();
      action(() => {
        button.textContent = 'Скопировано';
        window.setTimeout(() => { button.textContent = label; }, 1500);
      });
    });
    anchor.after(button);
  }

  function readMtsDetails() {
    const byId = (id) => document.querySelector('[data-testid="' + id + '"]');
    const value = (id) => byId(id)?.value?.trim() ?? '';
    if (!byId('order-comment-calculator-comment')) return;

    const rows = Array.from(document.querySelectorAll('[data-testid="order-comment-added-equip"]'));
    const equipment = rows.map((row) => {
      const mode = row.querySelector('[class*="addedEquipment__selectUsage"]')?.value ??
        row.querySelector('[class*="basket_line__variant"]')?.textContent ?? '';
      const quantity = row.querySelector('[class*="basket_line__count"]');
      const count = quantity?.querySelector('input')?.value ?? quantity?.textContent ?? '';
      const name = row.querySelector('[data-testid="order-comment-added-equip-name"]')?.textContent?.trim() ?? '';
      const primarySim = /^(?:sim|сим)[-‑\s]*карта\s*\(конвергент\)$/iu.test(name);
      return {
        name,
        mode: mode.trim(),
        count: Number(count.match(/\d+/u)?.[0] ?? (primarySim ? 1 : 0)),
      };
    });

    function purchaseMode(pattern, empty) {
      const items = equipment.filter((item) => pattern.test(item.name));
      if (!items.length) return empty;
      const modes = new Set(items.map(({ mode }) => {
        if (/продаж|покупк/iu.test(mode)) return 'покупка';
        if (/рассроч/iu.test(mode)) return 'рассрочка';
        if (/аренд/iu.test(mode)) return 'аренда';
        return '';
      }));
      return modes.size === 1 ? (modes.values().next().value || null) : null;
    }

    const dates = byId('date-range-block-toggle')?.textContent.match(/\d{1,2}\.\d{1,2}\.\d{4}/gu) ?? [];
    const start = dates[0]?.split('.').map(Number);
    function slotDate(id) {
      if (!start || !id) return '';
      const parts = byId('time-slot-picker-date-' + id)?.textContent.trim().match(/^(\d{1,2})\.(\d{1,2})/u);
      if (!parts) return '';
      const month = Number(parts[2]);
      const year = start[2] + Number(month < start[1]);
      return [year, parts[2].padStart(2, '0'), parts[1].padStart(2, '0')].join('-');
    }

    const active = document.querySelector('[data-testid^="time-slot-picker-"][class*="TimeSlotPicker_hour__active"]');
    const slot = active?.getAttribute('data-testid').match(/-index-(\d+)$/u)?.[1];
    const time = active?.textContent.trim().match(/^(\d{1,2}(?::\d{2})?)\s*[•·–—-]\s*(\d{1,2}(?::\d{2})?)$/u);
    return {
      name: ['lastname', 'firstname', 'secondname'].map((part) => value('input-order-client-' + part + '-input')).filter(Boolean).join(' '),
      mainPhone: normalizePhone(value('input-order-client-phone-input')),
      phone: normalizePhone(value('input-order-client-add-phone-input')),
      comment: value('order-comment-calculator-comment'),
      earliest: slotDate('1'),
      selected: slotDate(slot),
      selectedTime: time ? time[1] + '-' + time[2] : '',
      router: purchaseMode(/роутер/iu, 'Отказ'),
      tvBox: purchaseMode(/тв[-\s]оборудование|тв[-\s]приставка/iu, ''),
      cameras: equipment.filter((item) => /камера/iu.test(item.name)).reduce((total, item) => total + item.count, 0),
      mnp: equipment.reduce((total, {name, mode, count}) => {
        const transfer = /MNP|МНП/iu.test(name + ' ' + mode);
        const sim = /^(?:sim|сим)(?:[-‑\s]*карта)?(?:\s+МТС)?(?:\s*\((?:конвергент|дополнительная)\))?$/iu.test(name) &&
          /^(?:новая|своя)\s+(?:sim|сим)(?:[-‑\s]*карта)?$/iu.test(mode);
        return total + (transfer || sim ? count : 0);
      }, 0),
    };
  }

  function readMtsTariff() {
    const tariff = document.querySelector('[data-testid="order-comment-calculator-inet-speed-select"]');
    if (!tariff?.value) return;

    const speedRow = document.querySelector('[data-testid="order-comment-configurator-open-inet-speed"]')
      ?.closest('[class*="configurator_speedPromo"]');
    const speeds = Array.from(document.querySelectorAll('input[readonly], input[disabled]'))
      .map((input) => input.value).filter((value) => /^Скорость\s*:/iu.test(value));
    const text = speeds[0] ?? speedRow?.querySelector('input')?.value ??
      document.querySelector('[class*="configurator_tariff__speedAnotation"]')?.textContent;
    const speed = text?.match(/(\d+(?:[.,]\d+)?)\s*([гм])бит/iu);
    if (!speed) {
      const name = tariff.value.trim();
      if (mtsTariffSwitches(name)?.tv &&
          /(?:^|[^\p{L}\p{N}])тв(?=$|[^\p{L}\p{N}])/iu.test(name)) return { name, type: '' };
      return;
    }

    const mbps = Number(speed[1].replace(',', '.')) * (/^г$/iu.test(speed[2]) ? 1000 : 1);
    const plan = tariff.value.trim();
    const name = new RegExp('(?:^|\\s)' + mbps + '$').test(plan) ? plan : plan + ' ' + mbps;
    const category = Array.from(document.querySelectorAll('input[type="radio"]:checked'))
      .flatMap((radio) => Array.from(radio.labels ?? []))
      .map((label) => label.textContent.trim())
      .find((label) => /^Интернет\s*\+\s*(?:IPTV|ТВ)$/iu.test(label));
    const hasMinutes = /\d+\s*мин/iu.test(tariff.parentElement?.textContent ?? '');
    const type = category ? (hasMinutes ? 'Конвергент 3 в 1' : 'Интернет + ТВ') : '';
    return { name, type };
  }

  function copyProviderOrderNumber(event) {
    if (!(event.target instanceof Element)) return;
    if (event.target.closest('[data-testid="order-controls-make-order"], [data-testid="web-order-controls-submit"]')) {
      const tariff = readMtsTariff();
      const details = readMtsDetails();
      if (details) pendingDetails = details;
      if (tariff || document.querySelector('[data-testid="order-comment-calculator-comment"]')) pendingTariff = tariff;
    }
    const closeButton = event.target.closest('[data-testid="order-result-go-home"]');
    if (closeButton && closeButton === closingResultButton) return;

    const copyButton = event.target.closest('[data-testid="order-result-copy"], [data-testid="copy-request-id"]');
    if (!closeButton && !copyButton) return;

    event.preventDefault();
    event.stopImmediatePropagation();

    const number = document.querySelector('[data-testid="order-result-id"]')?.textContent.trim();
    const details = pendingDetails ?? readMtsDetails();
    const tariff = pendingTariff ?? readMtsTariff();
    if (!number || !orderNumberPattern.test(number) || !details) {
      window.alert('МТС: полный пакет заявки недоступен. Окно оставлено открытым.');
      return;
    }
    if (!closeButton) {
      copyOrderData(tariff, number, details);
      return;
    }
    if (copyingResultButtons.has(closeButton)) return;

    const attempt = {};
    copyingResultButtons.set(closeButton, attempt);
    function failed() {
      copyingResultButtons.delete(closeButton);
      window.alert('Не удалось подтвердить запись в буфер. Нажмите «Круто» ещё раз.');
    }
    const timeout = window.setTimeout(failed, 3000);
    try {
      copyOrderData(tariff, number, details, () => {
        if (copyingResultButtons.get(closeButton) !== attempt) return;
        copyingResultButtons.delete(closeButton);
        window.clearTimeout(timeout);
        if (!closeButton.isConnected) return;

        closingResultButton = closeButton;
        try {
          closeButton.click();
        } finally {
          closingResultButton = undefined;
        }
      });
    } catch {
      window.clearTimeout(timeout);
      failed();
    }
  }

  const fieldSelector = '#technical-capability-search-textarea, textarea[data-testid="search"], textarea[aria-label="Адрес подключения"]';
  const buttonId = 'adviser-mts-fill-address';
  const setTextareaValue =
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;

  function buildSearchAddress(text) {
    const fields = parseAddressFields(text);

    const region = fields.get('регион');
    const district = fields.get('район');
    const street = fields.get('улица');
    const house = fields.get('дом');
    const block = fields.get('блок')?.match(/^к(?:орп(?:ус)?)?\.?\s*(\d+[\p{L}]?)$/iu)?.[1];
    const building = fields.get('корпус')?.replace(/^к(?:орп(?:ус)?)?\.?\s*(?=\d)/iu, '') || block;

    if (!region || !street || !house) {
      throw new Error('Скопируйте данные из Advisor. Нужны регион, улица и дом.');
    }

    const isRegion = /(?:^|\s)(?:область|обл\.?|край|республика|округ)(?:\s|$)/iu.test(region);
    const locality = isRegion ? district : region;
    const houseNumber = building ? house + '/' + building : house;
    const structure = fields.get('стр');
    const apartment = fields.get('квартира');
    const query = [region, isRegion ? locality : '', street, houseNumber, structure ? 'стр ' + structure : '', apartment]
      .filter(Boolean).join(' ');

    return { query, region: isRegion ? region : '', locality, street, houseNumber, building, structure, apartment };
  }

  function normalizeAddress(value) {
    return value.trim().replace(/\s+/gu, ' ').toLocaleLowerCase('ru').replace(/ё/gu, 'е');
  }

  function normalizeStreet(value) {
    const types = {
      ул: 'улица', 'пр-кт': 'проспект', пер: 'переулок', ш: 'шоссе',
      'б-р': 'бульвар', наб: 'набережная',
    };
    const tokens = normalizeAddress(value).split(' ');
    const knownTypes = /^(?:ул|улица|пр-кт|проспект|пер|переулок|ш|шоссе|б-р|бульвар|наб|набережная|проезд)$/u;
    const first = tokens[0].replace(/\.$/u, '');
    const last = tokens.at(-1).replace(/\.$/u, '');
    let type = '';

    if (tokens.length > 1 && knownTypes.test(first)) {
      type = first;
      tokens.shift();
    } else if (tokens.length > 1 && knownTypes.test(last)) {
      type = last;
      tokens.pop();
    }

    const name = tokens.join(' ')
      .replace(/["«»“”„]/gu, '')
      .replace(/^им(?:\.\s*|(?:ени)?\s+)/u, 'имени ')
      .replace(/\s+/gu, ' ')
      .trim()
      .replace(/^(.+) (\d+-(?:я|й|е|ая|ый|ой|ое))$/u, '$2 $1');
    return { name, type: types[type] ?? type };
  }

  function matchesSuggestion(text, address) {
    const parts = text.split(',').map(normalizeAddress);
    const houseIndex = parts.findIndex((part) => /^д(?:ом)?\.?\s+/u.test(part));
    if (houseIndex < 1) return false;

    const normalizeRegion = (value) => normalizeAddress(value).replace(/\s+обл\.?$/u, ' область');
    const normalizeNumber = (value) => normalizeAddress(value)
      .replace(/\s*\/\s*|\s+к(?:орп(?:ус)?)?\.?\s*(?=\d)/gu, '/');
    const house = parts[houseIndex].replace(/^д(?:ом)?\.?\s+/u, '');
    const inlineStructure = house.match(/^(.+?)\s+стр(?:оение)?\.?\s*(\d.*)$/u);
    const separateBuilding = parts[houseIndex + 1]?.match(/^к(?:орп(?:ус)?)?\.?\s*(\d[\d\p{L}]*)$/u);
    const structureIndex = houseIndex + (separateBuilding ? 2 : 1);
    const separateStructure = parts[structureIndex]?.match(/^стр(?:оение)?\.?\s*(\d.*)$/u);
    const structure = inlineStructure?.[2] ?? separateStructure?.[1] ?? '';
    const apartmentIndex = structureIndex + Number(Boolean(separateStructure));
    const houseNumber = (inlineStructure?.[1] ?? house) + (separateBuilding ? '/' + separateBuilding[1] : '');
    const street = normalizeStreet(parts[houseIndex - 1]);
    const expectedStreet = normalizeStreet(address.street);
    const locality = parts.slice(0, houseIndex - 1).some((part) =>
      part.replace(/^(?:г(?:ород)?|п(?:оселок)?|с(?:ело)?|д(?:еревня)?|рп|пгт)\.?\s+/u, '') === normalizeAddress(address.locality || ''),
    );
    const apartment = parts[apartmentIndex]?.match(/^кв(?:артира)?\.?\s+(.+)$/u);

    return (!address.region || normalizeRegion(parts[0]) === normalizeRegion(address.region)) &&
      (!address.locality || locality) &&
      street.name === expectedStreet.name &&
      (!street.type || !expectedStreet.type || street.type === expectedStreet.type) &&
      normalizeNumber(houseNumber) === normalizeNumber(address.houseNumber) &&
      !(inlineStructure && separateStructure) &&
      structure === normalizeAddress(address.structure ?? '') &&
      (address.apartment
        ? apartment?.[1] === normalizeAddress(address.apartment) && parts.length === apartmentIndex + 1
        : parts.length === apartmentIndex);
  }

  function findAddressSuggestion(address) {
    const selector = '[data-testid="suggestions"] button[data-testid^="search-next-"]';
    const suggestions = [...document.querySelectorAll(selector)].filter(button =>
      !button.disabled && button.getClientRects().length);
    return address.building || address.houseNumber.includes('/') || address.structure
      ? suggestions.find(button => matchesSuggestion(button.innerText.trim(), address))
      : suggestions.find(button => button.getAttribute('data-testid') === 'search-next-0');
  }

  function selectMatchingSuggestion(field, address, button) {
    const deadline = Date.now() + 10000;
    let timer;
    let attempted = false;
    const watcher = new MutationObserver(() => {
      if (attempted) return;
      watcher.disconnect();
      window.clearTimeout(timer);
      timer = window.setTimeout(check, 0);
    });

    function stop() {
      window.clearTimeout(timer);
      watcher.disconnect();
      field.removeEventListener('input', cancelOnEdit);
    }

    function cancelOnEdit() {
      if (field.value !== address.query) stop();
    }

    function check() {
      if (!field.isConnected || field.value !== address.query) {
        stop();
        return;
      }

      if (Date.now() >= deadline) {
        button.title ||= address.building || address.houseNumber.includes('/') || address.structure
          ? 'МТС не нашёл точную подсказку с корпусом или строением. Выберите адрес вручную.'
          : 'Выберите адрес вручную: МТС не подтвердил верхнюю подсказку.';
        stop();
        return;
      }

      const suggestion = findAddressSuggestion(address);
      const next = document.querySelector('button[data-testid="search-next"]');
      const visible = suggestion?.getClientRects().length;
      const suggestionText = visible ? suggestion.innerText.trim() : '';
      const matches = suggestionText && matchesSuggestion(suggestionText, address);
      if (suggestionText && !matches) {
        button.title = 'Автовыбор: адрес не совпал.' + '\nAdvisor: ' + address.query + '\nМТС: ' + suggestionText;
      }
      if (attempted && (!visible || next?.disabled === false)) {
        button.title = '';
        stop();
        return;
      }

      if (visible && !suggestion.disabled) {
        if (matches) button.title = 'Автовыбор: адрес совпал, список пока открыт.';
        if (attempted) {
          stop();
          // Retry only while the dropdown is open and search is still disabled.
          const isHighlighted = [...suggestion.classList].some((name) => name.startsWith('SearchInput_Search__Result_Active__'));
          if (isHighlighted && next?.disabled && document.activeElement === field) {
            field.dispatchEvent(new KeyboardEvent('keydown', {
              key: 'Enter', code: 'Enter', bubbles: true, cancelable: true,
            }));
          }
          return;
        }

        watcher.disconnect();
        attempted = true;
        suggestion.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
        if (suggestion.isConnected && field.value === address.query) {
          suggestion.click();
        }
        timer = window.setTimeout(check, 250);
        return;
      }

      watcher.observe(document.body, {childList:true, subtree:true});
      timer = window.setTimeout(check, 50);
    }

    field.addEventListener('input', cancelOnEdit);
    check();
  }

  function addButton() {
    const field = document.querySelector(fieldSelector);
    const search = field?.closest('[data-testid="search-address"], #searchAddress');
    if (!field || document.getElementById(buttonId)) return;

    const button = document.createElement('button');
    button.id = buttonId;
    button.type = 'button';
    button.textContent = 'Заполнить адрес из Advisor';
    button.style.cssText = 'flex:0 0 auto;width:auto;max-width:140px;padding:4px 8px;border:0;border-radius:4px;background:transparent;color:inherit;font:inherit;font-size:12px;line-height:1.25;cursor:pointer';

    button.addEventListener('click', async () => {
      button.title = '';
      button.disabled = true;
      try {
        let copied;
        try {
          copied = await navigator.clipboard.readText();
        } catch {
          throw new Error('Браузер не дал прочитать буфер. Разрешите доступ для ЛК МТС и повторите.');
        }

        const address = buildSearchAddress(copied);
        const currentField = document.querySelector(fieldSelector);
        if (!currentField || currentField.disabled || currentField.readOnly) return;

        currentField.focus();
        setTextareaValue.call(currentField, address.query);
        currentField.dispatchEvent(new Event('input', { bubbles: true }));
        selectMatchingSuggestion(currentField, address, button);
      } catch (error) {
        window.alert(error.message);
      } finally {
        button.disabled = false;
      }
    });

    if (search) search.after(button);
    else field.after(button);
  }

  function mountMtsButtons() {
    addButton();
    mountMtsCopyButtons();
  }

  mountMtsButtons();
  new MutationObserver(mountMtsButtons).observe(document.documentElement, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['id', 'data-testid', 'aria-label'],
  });
    });
  }

  if (host === 'oao.mgts.ru' && (path.startsWith('/v1/') || /^\/step(?:1|2|3|5|7)(?:\/|$)/u.test(path))) {
    start('mgts.js', () => {
    'use strict';

    const normalize = value => value.trim().toLowerCase().replace(/ё/g, 'е')
        .replace(/\s+/g, ' ');
    const houseKey = value => normalize(value).replace(/^(?:д\.\s*|(?:дом|д)\s+)/u, '').replace(/[\s,.]+/g, '')
        .replace(/корпус/g, 'корп').replace(/строение/g, 'стр');
    const streetTypes = {
        'ул': 'улица', 'улица': 'улица', 'просп': 'проспект', 'пр-т': 'проспект', 'пр-кт': 'проспект',
        'проспект': 'проспект', 'б-р': 'бульвар', 'бул': 'бульвар', 'бульвар': 'бульвар',
        'пер': 'переулок', 'переулок': 'переулок', 'проезд': 'проезд', 'ш': 'шоссе',
        'шоссе': 'шоссе', 'пл': 'площадь', 'площадь': 'площадь', 'наб': 'набережная',
        'набережная': 'набережная', 'аллея': 'аллея', 'мкр': 'микрорайон',
        'мкр-н': 'микрорайон', 'микрорайон': 'микрорайон',
    };
    const cityKey = value => normalize(value).replace(/^(?:г\.\s*|(?:г|город)\s+)/u, '');
    const visible = element => element.getClientRects().length > 0;
    const settlementTypes = new Map([
        ['п', 'поселок'], ['пос', 'поселок'], ['поселок', 'поселок'],
        ['д', 'деревня'], ['дер', 'деревня'], ['деревня', 'деревня'],
        ['с', 'село'], ['село', 'село'],
    ]);

    function settlementParts(value) {
        const words = value.split(',')[0].trim().split(/\s+/u);
        const typeOf = word => settlementTypes.get(normalize(word).replace(/\.$/u, ''));
        const first = typeOf(words[0]);
        const last = typeOf(words.at(-1));
        if (words.length > 1 && first) return { type: first, name: words.slice(1).join(' ') };
        if (words.length > 1 && last) return { type: last, name: words.slice(0, -1).join(' ') };
        return null;
    }

    function settlementKey(value) {
        const settlement = settlementParts(value);
        return settlement ? settlement.type + ':' + normalize(settlement.name) : '';
    }

    function streetParts(value) {
        const words = value.trim().split(/\s+/u);
        const typeOf = word => streetTypes[normalize(word).replace(/\.$/u, '')];
        const first = typeOf(words[0]);
        const last = typeOf(words.at(-1));
        if (words.length > 1 && first) return { type: first, name: words.slice(1).join(' ') };
        if (words.length > 1 && last) return { type: last, name: words.slice(0, -1).join(' ') };
        return { type: '', name: value.trim() };
    }

    function streetLocation(name) {
        const districtFirst = name.match(/^(?:микрорайон|мкр(?:-н)?\.?)\s+([^,]+),\s*(.+)$/iu);
        if (districtFirst) return { district: districtFirst[1].trim(), name: districtFirst[2] };
        const districtLast = name.match(/^(.+?)\s+\(([^()]+)\)$/u);
        if (districtLast) {
            return { district: districtLast[2].replace(/^(?:микрорайон|мкр(?:-н)?\.?)\s+/iu, ''), name: districtLast[1] };
        }
        return { district: '', name };
    }

    function streetKey(value, requiredType) {
        const { type, name: fullName } = streetParts(value);
        const { name, district } = streetLocation(fullName);
        const key = normalize(ordinalFirst(name));
        const qualified = district ? key + ' (' + normalize(district) + ')' : key;
        return requiredType ? type + ':' + qualified : qualified;
    }

    function ordinalFirst(name) {
        return name.replace(/^(.+?)\s+(\d+-[яйе])$/iu, '$2 $1');
    }

    function parseAddress(text) {
        const fields = parseAddressFields(text);
        let street = fields.get('улица');
        const number = fields.get('дом');
        if (!street || !number) throw new Error('В буфере нужны поля «улица» и «дом» из Advisor.');
        const block = fields.get('блок')?.match(/^к(?:орп(?:ус)?)?\.?\s*(\d+[\p{L}]?)$/iu)?.[1];
        const building = fields.get('корпус')?.replace(/^к(?:орп(?:ус)?)?\.?\s*(?=\d)/iu, '') || block;
        const structure = fields.get('стр');
        const explicitCity = fields.get('населенный пункт') || fields.get('город');
        const region = cityKey(fields.get('регион') || '');
        const district = fields.get('район');
        const locality = cityKey(explicitCity || district || '');
        const genericLocality = /^(?:районы?|поселки|деревни|села)$/u.test(locality);
        const settlement = region === 'московская область' && (!locality || genericLocality)
            ? settlementParts(street) : null;
        let city = explicitCity;
        if (settlement) {
            city = settlement.type + ' ' + settlement.name;
            street = 'Дома без улицы';
        } else if (locality === 'зеленоград' || region === 'зеленоград' ||
            (cityKey(district || '') === 'зеленоград' && locality === 'москва')) {
            city = 'Зеленоград';
        } else if (region === 'москва') {
            city = 'Москва';
        } else if (region === 'московская область' && (!city || genericLocality)) {
            if (!district || genericLocality) {
                throw new Error('В адресе Московской области нужен населённый пункт. Уточните его в Advisor.');
            }
            city = district;
        } else if (!city && district && region === locality) {
            city = district;
        }
        return {
            city,
            settlement,
            street,
            house: [number, building && 'корп.' + building, structure && 'стр.' + structure]
                .filter(Boolean).join(', '),
            apartment: fields.get('квартира') || '',
        };
    }

    async function waitFor(find, message) {
        const deadline = Date.now() + 7000;
        do {
            const result = find();
            if (result) return result;
            await nextFormUpdate();
        } while (Date.now() < deadline);
        throw new Error(message);
    }

    function findLabel(name) {
        return [...document.querySelectorAll('.field-getCity > label')].find(element =>
            visible(element) && normalize(element.textContent) === normalize(name));
    }

    function findControl(name) {
        const selection = findLabel(name)?.parentElement.querySelector(
            ':scope > .select2-container .select2-selection'
        );
        return selection?.matches('.select2-selection--load, [aria-disabled="true"]') ? null : selection;
    }

    function selectedValue(selection) {
        const display = selection?.querySelector('.select2-selection__rendered');
        return display?.getAttribute('title') || display?.textContent.replace(/^\s*×\s*/u, '').trim() || '';
    }

    function preferExactCity(choices, expected) {
        if (choices.length < 2) return choices;
        const exact = choices.filter(option => normalize(option.textContent) === normalize(expected));
        return exact.length ? exact : choices;
    }

    async function selectOption(name, expected, query, key) {
        const selection = await waitFor(() => findControl(name), 'Поле «' + name + '» недоступно.');
        const expectedKey = key(expected);
        if (key(selectedValue(selection)) === expectedKey) return;

        const group = selection.closest('.field-getCity');
        const getDropdown = () => {
            const dropdown = group.querySelector('.select2-container--open .select2-dropdown');
            return dropdown && visible(dropdown) ? dropdown : null;
        };
        if (!getDropdown()) selection.click();
        const dropdown = await waitFor(getDropdown, 'Не открылся список «' + name + '».');
        const priorMessage = dropdown.querySelector('.select2-results__message');
        if (query) {
            const input = dropdown.querySelector('.select2-search__field');
            if (input) {
                input.value = query.replace(/ё/gu, 'е').replace(/Ё/gu, 'Е');
                input.dispatchEvent(new Event('input', { bubbles: true }));
            }
        }

        const option = await waitFor(() => {
            const currentDropdown = getDropdown();
            const options = currentDropdown?.querySelectorAll(
                '.select2-results__option:not(.select2-results__message):not([aria-disabled="true"])'
            ) || [];
            const matches = [...options].filter(element =>
                visible(element) && key(element.textContent) === expectedKey);
            const choices = key === cityKey ? preferExactCity(matches, expected) : matches;
            if (choices.length > 1) throw new Error('В списке «' + name + '» несколько совпадений.');
            const message = currentDropdown?.querySelector('.select2-results__message');
            if (!choices.length && message && message !== priorMessage &&
                /^(?:совпадений не найдено|нет результатов|ничего не найдено)[.!]?$/iu.test(message.textContent.trim())) {
                throw new Error('МГТС не нашёл «' + expected + '» в поле «' + name + '».');
            }
            return choices[0];
        }, 'В списке «' + name + '» нет точного совпадения: ' + expected + '.');
        option.click();
        await waitFor(() => key(selectedValue(findControl(name))) === expectedKey,
            'МГТС не подтвердил выбор в поле «' + name + '».');
    }

    function mount() {
        const heading = [...document.querySelectorAll('h1, h2, h3, h4')].find(
            element => normalize(element.textContent) === 'новый поиск');
        const anchor = findLabel('Населенный пункт') || heading;
        if (!anchor || document.getElementById('mgts-insert-address')) return;

        const panel = document.createElement('div');
        panel.style.margin = '6px 0';
        const button = document.createElement('button');
        button.id = 'mgts-insert-address';
        button.type = 'button';
        button.className = 'btn btn-primary btn-sm';
        button.textContent = 'Вставить адрес';
        const status = document.createElement('div');
        status.setAttribute('role', 'status');
        panel.append(button, status);
        anchor.before(panel);

        button.addEventListener('click', async () => {
            button.disabled = true;
            status.textContent = 'Заполняю адрес…';
            try {
                let text;
                try {
                    text = await navigator.clipboard.readText();
                } catch {
                    text = window.prompt('Вставьте текст из «Копировать всё» в Advisor.');
                }
                if (!text) {
                    status.textContent = 'Текст адреса не получен.';
                    return;
                }
                const address = parseAddress(text);
                if (address.city) {
                    status.textContent = 'Ищу населённый пункт «' + address.city + '»…';
                    await selectOption('Населенный пункт', address.city, address.settlement?.name || address.city,
                        address.settlement ? settlementKey : cityKey);
                }
                const { name: fullName, type } = streetParts(address.street);
                const { name } = streetLocation(fullName);
                const streetQuery = ordinalFirst(name);
                status.textContent = 'Ищу улицу или микрорайон «' + address.street + '»…';
                await selectOption('Улица', address.street,
                    streetQuery.length >= 3 ? streetQuery : address.street,
                    value => streetKey(value, type));
                status.textContent = 'Ищу дом «' + address.house + '»…';
                await selectOption('Дом', address.house, address.house.split(',')[0], houseKey);
                if (address.apartment) {
                    status.textContent = 'Ищу квартиру «' + address.apartment + '»…';
                    await selectOption('Квартира', address.apartment, address.apartment, normalize);
                }
                status.textContent = address.city
                    ? 'Сверьте заполненный адрес перед поиском.'
                    : 'Сверьте адрес и населённый пункт, оставленный в форме.';
            } catch (error) {
                status.textContent = error.message;
            } finally {
                button.disabled = false;
            }
        });
    }

    function readSubscriberFields() {
        const fields = new Map();
        for (const heading of document.querySelectorAll('.infoAbonent .bs-callout > h5')) {
            const label = heading.textContent.trim().replace(/:$/, '');
            const value = [...heading.parentElement.childNodes]
                .filter(node => node.nodeType === Node.TEXT_NODE)
                .map(node => node.textContent).join('').trim();
            if (value) fields.set(label, value);
        }
        return fields;
    }

    function tariffStorageKey(order) {
        return /^\d+$/u.test(order || '') ? 'mgts-tariff:' + order : '';
    }

    function primarySimStorageKey(order) {
        return /^\d+$/u.test(order || '') ? 'mgts-primary-sim:' + order : '';
    }

    function readPrimarySim(form) {
        const select = form.querySelector('select.mobileConnectedSelect');
        const service = select?.closest('p')?.querySelector('input.services[type="checkbox"][type_serv="MVNO"]');
        if (!select || !service) return '';
        if (!service.checked) return 'Мобильная связь не выбрана';
        return ({ '0': 'Новый номер', '1': 'Действующая SIM МТС', '2': 'Перенос номера (MNP)' })[select.value] || '';
    }

    function recordPrimarySim(form) {
        if (!form) return;
        const key = primarySimStorageKey(readSubscriberFields().get('Текущий заказ'));
        const value = readPrimarySim(form);
        if (key && value) GM_setValue(key, { value, savedAt: Date.now() });
    }

    function savedPrimarySim(order) {
        const key = primarySimStorageKey(order);
        if (!key) return '';
        const saved = GM_getValue(key);
        if (!saved) return '';
        if (Date.now() - saved.savedAt < 24 * 60 * 60 * 1000) return saved.value;
        GM_deleteValue(key);
        return '';
    }

    function readAdditionalSims(form) {
        let mnp = 0;
        let ordinary = 0;
        for (const row of form.querySelectorAll('.deviceType[name="SIM_EXT"]')) {
            if (!row.querySelector('input[type="checkbox"][name$="[checkedItem]"]')?.checked) continue;
            const option = row.querySelector('select.cpeId')?.selectedOptions[0];
            const label = option?.textContent.trim() || '';
            if (option?.value === '1520' || /\bMNP\b|перенос\s+номера/iu.test(label)) mnp++;
            else if (option?.value === '1350' || /^сим-карта МТС$/iu.test(label)) ordinary++;
            else return null;
        }
        return { mnp, ordinary };
    }

    function recordAdditionalSims(form) {
        if (!form) return;
        const order = readSubscriberFields().get('Текущий заказ');
        if (!/^\d+$/u.test(order || '')) return;
        const key = 'mgts-additional-sims:' + order;
        const counts = readAdditionalSims(form);
        if (counts) GM_setValue(key, { ...counts, savedAt: Date.now() });
        else GM_deleteValue(key);
    }

    function savedSimCounts(order) {
        const primary = savedPrimarySim(order);
        if (!primary) return null;
        const key = 'mgts-additional-sims:' + order;
        const additional = GM_getValue(key);
        if (!additional) return null;
        if (Date.now() - additional.savedAt >= 24 * 60 * 60 * 1000) {
            GM_deleteValue(key);
            return null;
        }
        return {
            mnp: additional.mnp + Number(primary === 'Перенос номера (MNP)'),
            ordinary: additional.ordinary + Number(primary === 'Новый номер'),
        };
    }

    function readSavedTariff(order) {
        const key = tariffStorageKey(order);
        if (!key) return [];
        try {
            const saved = GM_getValue(key);
            if (saved && Date.now() - saved.savedAt < 24 * 60 * 60 * 1000 && Array.isArray(saved.fields)) {
                return saved.fields;
            }
            if (saved) GM_deleteValue(key);
            return JSON.parse(sessionStorage.getItem(key)) || [];
        } catch {
            return [];
        }
    }

    function collectTariff(form) {
        const text = element => element?.textContent.trim() || '';
        const packageName = form.querySelector('#select2-decreeMain-container')?.getAttribute('title');
        const rows = [...form.querySelectorAll('.div-select.bs-callout-packet')].filter(visible)
            .map(row => {
                const select = row.querySelector('select.selectProfile');
                const option = select?.selectedOptions[0];
                return {
                    label: text(row.querySelector('h6 b')),
                    equipment: text(row.querySelector('.packetSelectBottomDiv > div')),
                    profile: select ? (option?.value && option.value !== '0' ? text(option) : '')
                        : text(row.children[1]),
                    price: text(row.querySelector('.targetPrice, .notTpPrice')),
                };
            });
        const isRouter = row => /роутер|(?:^|[\s(])ONT(?:$|[\s)])/iu.test(row.equipment);
        const isTvBox = row => /тв[-\s]приставка|тв[-\s]декодер/iu.test(row.equipment);
        function equipmentMode(predicate) {
            const profiles = rows.filter(predicate).map(row => row.profile).filter(Boolean);
            const modes = new Set(profiles.map(profile => {
                if (/рассроч/iu.test(profile)) return 'рассрочка';
                if (/аренд/iu.test(profile)) return 'аренда';
                if (/продаж|покупк|выкуп/iu.test(profile)) return 'покупка';
                return '';
            }));
            return modes.size === 1 ? [...modes][0] : '';
        }
        const internet = rows.find(row => /^интернет/iu.test(row.label) && row.profile);
        const tariffRows = rows.filter(row => row.profile &&
            /^(?:интернет|телевидение|мобильная связь)/iu.test(row.label));
        const amounts = tariffRows.map(row => {
            const price = row.price.match(/^([\d\s]+(?:[,.]\d{1,2})?)\s*руб\.?$/iu);
            return price ? Number(price[1].replace(/\s/g, '').replace(',', '.')) : NaN;
        });
        const basePrice = tariffRows.length && amounts.every(Number.isFinite)
            ? String(Math.round(amounts.reduce((sum, amount) => sum + amount, 0) * 100) / 100).replace('.', ',') + ' руб.'
            : '';
        const equipmentPrice = predicate => {
            const matching = rows.filter(row => predicate(row) && row.profile);
            return matching.length === 1 ? matching[0].price : '';
        };
        const activateMobileAndKion = tariffRows.some(row => /^мобильная связь/iu.test(row.label)) &&
            tariffRows.some(row => /^телевидение/iu.test(row.label) && /кион|kion/iu.test(row.profile));
        const speed = internet?.profile.match(/(\d+(?:[.,]\d+)?)\s*([мг])б(?:ит)?\s*\/\s*с\s*$/iu);
        const displayName = packageName?.match(/(МТС\s+Дома\s+.+?)\s+(\d+(?:[.,]\d+)?)\s*([мг])бит\/с(?:\s+.*)?$/iu);
        const amount = speed?.[1] ?? displayName?.[2];
        const unit = speed?.[2] ?? displayName?.[3];
        const mbps = amount && Number(amount.replace(',', '.')) * (/^г$/iu.test(unit) ? 1000 : 1);
        const tariff = displayName && mbps ? displayName[1] + ' ' + mbps : '';
        return [
            ['Пакет МГТС', packageName?.startsWith('Выберите ') ? '' : packageName],
            ['Тариф для Advisor', tariff],
            ['Скорость тарифа', mbps ? String(mbps) : ''],
            ['Абонплата за тариф', basePrice],
            ['Условия роутера', equipmentMode(isRouter)],
            ['Цена роутера', equipmentPrice(isRouter)],
            ['Условия ТВ-приставки', equipmentMode(isTvBox)],
            ['Цена ТВ-приставки', equipmentPrice(isTvBox)],
            ['Активация SIM и КИОН', activateMobileAndKion ? 'да' : ''],
            ['Плата за услуги в месяц', text(form.querySelector('.targetSumPrice'))],
            ...rows.filter(row => row.price && (row.profile || row.label === 'Подключение к сети'))
                .map(row => ['Цена — ' + (row.equipment || row.label),
                    row.profile ? row.profile + ' — ' + row.price : row.price]),
        ].filter(([, value]) => value);
    }

    function rememberTariff(event) {
        const save = event.target instanceof Element && event.target.closest('#savePackage');
        if (!save || save.disabled) return;
        const status = document.getElementById('mgts-tariff-status');
        try {
            const key = tariffStorageKey(readSubscriberFields().get('Текущий заказ'));
            if (!key || !save.form) throw new Error('Не найдены форма тарифа или текущий заказ.');
            const fields = collectTariff(save.form);
            if (!fields.some(([name]) => name === 'Пакет МГТС' || name === 'Тариф для Advisor')) {
                throw new Error('Не удалось прочитать выбранный пакет.');
            }
            GM_setValue(key, { savedAt: Date.now(), fields });
            if (status) status.textContent = 'Скрипт записал условия тарифа для текущего заказа.';
        } catch (error) {
            if (status) status.textContent = 'Тариф для Advisor не записан. ' + error.message;
        }
    }

    function orderServices(form) {
        return [...form.querySelectorAll('#new_services_message .panel-body div')]
            .filter(element => !element.children.length && /^№\s*\d+/.test(element.textContent.trim()))
            .map(element => element.textContent.trim());
    }

    function transferCount(form, services = orderServices(form)) {
        const counts = savedSimCounts(readSubscriberFields().get('Текущий заказ'));
        if (counts) return counts.mnp;
        const { explicitMnp, genericSims } = countMgtsSimServices(services);
        const regular = form.querySelector('#mgts-regular-sim-count');
        const ordinary = Math.min(genericSims, Math.max(0, Math.trunc(Number(regular?.value) || 0)));
        return explicitMnp || Math.max(0, genericSims - ordinary);
    }

    function collectOrder(form) {
        const fields = readSubscriberFields();
        const number = fields.get('Телефон');
        if (!number) throw new Error('В блоке абонента не заполнено поле «Телефон».');
        fields.delete('Телефон');

        const getValue = selector => form.querySelector(selector)?.value.trim();
        const slot = form.querySelector('input[name="timeslot"]:checked');
        const earliest = [...form.querySelectorAll('input[name="timeslot"]:not(:disabled)[appointmentstart]')]
            .map(input => input.getAttribute('appointmentstart'))
            .filter(value => /^\d{4}-\d{2}-\d{2}T/u.test(value))
            .sort()[0];
        const services = orderServices(form);
        const simCounts = savedSimCounts(fields.get('Текущий заказ'));
        const features = [...form.querySelectorAll('input[type="checkbox"][data-title-id]:checked')]
            .map(input => input.closest('label')?.textContent.trim()).filter(Boolean);
        const lines = [
            ['Номер заявки МГТС', number],
            ...fields,
            ['Статус предзаказа', form.querySelector('#commonform-preorderstatus option:checked')?.textContent.trim()],
            ['Комментарий к предзаказу', getValue('#commonform-comment')],
            ['Комментарий к наряду', getValue('#step7form-comment')],
            ['Номер договора в FF', getValue('#CONTRACT_NUMBER')],
            ['Номер лицевого счёта в FF', getValue('#PERSONAL_ACCOUNT_NUMBER')],
            ['Ближайший доступный интервал, начало', earliest],
            ['Выбранный интервал, начало', slot?.getAttribute('appointmentstart')],
            ['Выбранный интервал, окончание', slot?.getAttribute('appointmentfinish')],
            ['Признаки', features.join(', ')],
            ['Основная SIM', savedPrimarySim(fields.get('Текущий заказ'))],
            ['Количество МНП', simCounts || services.length ? String(transferCount(form, services)) : ''],
            ['Количество SIM с новым номером', simCounts ? String(simCounts.ordinary) : ''],
            ...readSavedTariff(fields.get('Текущий заказ')),
        ].filter(([, value]) => value).map(([label, value]) => label + ': ' + value);
        if (services.length) lines.push('Заявки АСРЗ:', ...services);
        return lines.join('\n');
    }

    const createOrderSelector = 'button[id^="create-new"]';

    async function copyOrder(form) {
        const status = form.querySelector('#mgts-copy-order-status');
        try {
            updateMnpComment(form);
            const order = collectOrder(form);
            GM_setClipboard(order, 'text', () => {
                if (status) status.textContent = /^Пакет МГТС:|^Тариф для Advisor:/mu.test(order)
                    ? 'Данные заявки и условия тарифа скопированы.'
                    : 'Данные заявки скопированы. Условия тарифа для текущего заказа не найдены.';
            });
        } catch (error) {
            if (status) status.textContent = 'Ошибка копирования. ' + error.message;
        }
    }

    const initializedOrderComments = new WeakSet();
    const initializedMnpComments = new WeakSet();

    function updateMnpComment(form) {
        const field = form.querySelector('#step7form-comment');
        if (!field || field.disabled || field.readOnly ||
            (!orderServices(form).length && !savedSimCounts(readSubscriberFields().get('Текущий заказ')))) return;
        const count = transferCount(form);
        const previous = field.value.replace(/(?:^|[ \t]+)МНП кол-во \d+ шт\.(?=$|\s)/giu, '').trim();
        const value = [previous, count ? 'МНП кол-во ' + count + ' шт.' : ''].filter(Boolean).join(' ');
        if (value === field.value) return;
        field.value = value;
        field.dispatchEvent(new Event('input', { bubbles: true }));
        field.dispatchEvent(new Event('change', { bubbles: true }));
    }

    function mountSimCorrection(form) {
        const field = form.querySelector('#step7form-comment');
        if (!field || form.querySelector('#mgts-regular-sim-count')) return;
        if (savedSimCounts(readSubscriberFields().get('Текущий заказ'))) return;
        const { explicitMnp, genericSims } = countMgtsSimServices(orderServices(form));
        if (explicitMnp || !genericSims) return;
        const label = document.createElement('label');
        label.style.cssText = 'display:block;margin:6px 0;font-weight:normal';
        label.textContent = 'Обычных SIM в списке АСРЗ (' + genericSims + ' всего) ';
        const input = document.createElement('input');
        input.id = 'mgts-regular-sim-count';
        input.type = 'number';
        input.min = '0';
        input.max = String(genericSims);
        input.step = '1';
        input.value = '0';
        input.style.width = '60px';
        input.addEventListener('change', () => updateMnpComment(form));
        label.append(input);
        field.after(label);
    }

    function fillOrderComment(form) {
        const field = form.querySelector('#step7form-comment');
        if (!field || field.disabled || field.readOnly || initializedOrderComments.has(field)) return;
        const order = readSubscriberFields().get('Текущий заказ');
        const generated = buildMgtsComment(new Map(readSavedTariff(order)));
        if (!generated) return;
        initializedOrderComments.add(field);
        if (field.value.includes(generated)) return;
        field.value = [field.value.trim(), generated].filter(Boolean).join(' ');
        field.dispatchEvent(new Event('input', { bubbles: true }));
        field.dispatchEvent(new Event('change', { bubbles: true }));
    }

    function mountOrder() {
        const form = document.querySelector('#step7-form');
        if (!form) return;
        fillOrderComment(form);
        mountSimCorrection(form);
        const comment = form.querySelector('#step7form-comment');
        if (comment && !initializedMnpComments.has(comment) &&
            (orderServices(form).length || savedSimCounts(readSubscriberFields().get('Текущий заказ')))) {
            initializedMnpComments.add(comment);
            updateMnpComment(form);
        }

        const startDate = form.querySelector('#step7form-intervalstart');
        if (startDate) {
            startDate.readOnly = true;
            const dateGroup = startDate.closest('#step7form-intervalstart-kvdate');
            if (dateGroup) dateGroup.inert = true;
        }

        const createButton = form.querySelector(createOrderSelector);
        const existingPanel = form.querySelector('#mgts-copy-order')?.parentElement;
        if (existingPanel) {
            if (createButton && createButton.nextElementSibling !== existingPanel) {
                createButton.after(existingPanel);
            }
            return;
        }

        const panel = document.createElement('div');
        panel.style.margin = '8px 0';
        const button = document.createElement('button');
        button.id = 'mgts-copy-order';
        button.type = 'button';
        button.className = 'btn btn-primary btn-sm';
        button.textContent = 'Скопировать данные заявки';
        const status = document.createElement('span');
        status.id = 'mgts-copy-order-status';
        status.setAttribute('role', 'status');
        status.style.marginLeft = '8px';
        panel.append(button, status);
        if (createButton) createButton.after(panel);
        else form.append(panel);
        button.addEventListener('click', () => copyOrder(form));
    }

    function selectDealerCompany(form) {
        const channel = form?.querySelector('#channel');
        if (!channel || channel.disabled) return;
        if (!channel.value || channel.value === '0') {
            if (![...channel.options].some(option => option.value === 'DEALER' && !option.disabled)) return;
            channel.value = 'DEALER';
            channel.dispatchEvent(new Event('change', { bubbles: true }));
        }
        if (channel.value !== 'DEALER') return;

        const company = form.querySelector('#source');
        if (!company || company.disabled || (company.value && company.value !== '0')) return;
        const option = [...company.options].find(item =>
            item.value === 'DEALER.ONLINE_SERVICES' && !item.disabled && !item.hidden);
        if (!option) return;
        company.value = option.value;
        company.dispatchEvent(new Event('change', { bubbles: true }));
    }

    if (location.pathname.startsWith('/step1')) {
        selectDealerCompany(document.getElementById('step1-form'));
        document.addEventListener('submit', event => {
            if (event.target.id === 'step1-form') recordPrimarySim(event.target);
        }, true);
        document.addEventListener('click', event => {
            const next = event.target instanceof Element && event.target.closest('#next-step, #toStepTwo');
            if (next && !next.disabled) recordPrimarySim(document.getElementById('step1-form'));
        }, true);
        return;
    }

    if (location.pathname.startsWith('/step2')) {
        document.addEventListener('submit', event => {
            if (event.target.id === 'step2-form') recordAdditionalSims(event.target);
        }, true);
        document.addEventListener('click', event => {
            const next = event.target instanceof Element && event.target.closest('#step2-form #next-step, #step2-form #next');
            if (next && !next.disabled) recordAdditionalSims(next.form);
        }, true);
        return;
    }

    if (location.pathname.startsWith('/step3')) {
        const save = document.getElementById('savePackage');
        if (save && !document.getElementById('mgts-tariff-status')) {
            const status = document.createElement('span');
            status.id = 'mgts-tariff-status';
            status.setAttribute('role', 'status');
            save.before(status);
        }
        document.addEventListener('click', rememberTariff, true);
        return;
    }

    if (location.pathname.startsWith('/step5')) {
        const defaults = document.querySelector('#step5-form input[type="checkbox"]#infomainform-isdefaultpersonaldata');
        if (defaults && !defaults.checked && !defaults.disabled) defaults.click();
        return;
    }

    document.addEventListener('click', event => {
        const button = event.target instanceof Element && event.target.closest(createOrderSelector);
        const form = button?.closest('#step7-form');
        if (form) void copyOrder(form);
    }, true);

    mountOrder();
    mount();
    new MutationObserver(() => {
        mountOrder();
        mount();
    }).observe(document.body, { childList: true, subtree: true });
    });
  }

  if (host === 'eissd.rt.ru' && path.startsWith('/order/phys/edit')) {
    start('rostelecom.js', () => {
  'use strict';

  const regionSelector = 'input[name="regionName"]';
  const addressField = (name) => document.querySelector('input[data-field="' + name + '"][data-validator="address"]');
  const visible = (element) => Boolean(element?.getClientRects().length);
  const normalize = (value) => value.trim().toLocaleLowerCase('ru').replace(/ё/gu, 'е').replace(/\s+/gu, ' ');
  const regionKey = value => normalize(value).replace(/\s+обл\.?$/u, ' область')
    .replace(/^(?:г\.|город)\s+/u, '').replace(/\s+г\.?$/u, '')
    .replace(/^(.+?)\s+(?:республика|респ\.?)$/u, 'республика $1')
    .replace(/^респ\.?\s+/u, 'республика ');
  const regionDirectory = new Map([...addressRegions].map(([label, record]) => [regionKey(label), record]));
  const northwestRegions = new Set([
    'Архангельская область', 'Вологодская область', 'Калининградская область',
    'Республика Карелия', 'Республика Коми', 'Ленинградская область',
    'Мурманская область', 'Новгородская область', 'Псковская область', 'Санкт-Петербург',
  ].map(regionKey));

  function parseAddress(text) {
    const fields = parseAddressFields(text);
    const sourceRegion = fields.get('регион');
    const street = fields.get('улица');
    const house = fields.get('дом');
    if (!sourceRegion || !street || !house) throw new Error('Скопируйте адрес кнопкой «Копировать всё» в Advisor.');

    const isArea = /(?:^|\s)(?:область|обл\.?|край|республика|округ)(?:\s|$)/iu.test(sourceRegion);
    const city = regionKey(sourceRegion) === 'санкт-петербург' ? 'Санкт-Петербург'
      : fields.get('населенный пункт') || fields.get('город') || (isArea ? fields.get('район') : sourceRegion);
    const cleanPart = (value) => value?.replace(/^(?:корп(?:ус)?|к|стр(?:оение)?)\.?\s*(?=\d)/iu, '');
    const block = fields.get('блок')?.match(/^к(?:орп(?:ус)?)?\.?\s*(\d+[\p{L}]?)$/iu)?.[1];
    const building = cleanPart(fields.get('корпус')) || block;
    const structure = cleanPart(fields.get('стр'));
    if (building && structure) throw new Error('Адрес содержит и корпус, и строение. Уточните формат ввода дома в РТ.');
    const record = regionDirectory.get(regionKey(sourceRegion)) ??
      (!isArea && city ? regionDirectory.get(regionKey(city)) : undefined);
    const regionCity = !isArea && record && regionKey(sourceRegion) !== regionKey(record[0]) &&
      regionKey(sourceRegion) !== regionKey(record[1]) ? sourceRegion : undefined;
    return {
      region: record?.[0] ?? (isArea ? sourceRegion.replace(/\s+обл\.?$/iu, ' область') : undefined),
      territory: record?.[1],
      city, regionCity, street, house: [house, building || structure].filter(Boolean).join(' '),
      houseQuery: house,
      apartment: fields.get('квартира'),
    };
  }

  async function waitFor(getValue, message, timeout = 5000) {
    const deadline = Date.now() + timeout;
    do {
      const value = getValue();
      if (value) return value;
      await nextFormUpdate();
    } while (Date.now() < deadline);
    throw new Error(message);
  }

  function nativeRegionSelect() {
    const regionLabel = [...document.querySelectorAll('label')].find(label =>
      normalize(label.textContent).replace(/\s*\*$/u, '') === 'регион');
    return regionLabel?.control?.matches('select') ? regionLabel.control
      : document.querySelector('select[name="regionName"], select[name="regionId"], select[name="region"]');
  }

  async function chooseRegion(region, city, territory) {
    const input = document.querySelector(regionSelector);
    const nativeSelect = nativeRegionSelect();
    if (!region) {
      const current = nativeSelect ? (nativeSelect.value ? nativeSelect.selectedOptions[0]?.textContent.trim() : '') : input?.value.trim();
      if (!current || /^[-–—\s]*не выбран[-–—\s]*$/iu.test(current) ||
          !window.confirm('Регион не определён по адресу Advisor. Использовать текущий регион «' + current + '»?')) {
        throw new Error('Для города «' + city + '» нужен регион из Advisor или соответствие в справочнике РТ.');
      }
      return;
    }
    const names = [region, territory].filter(Boolean).map(regionKey);
    function findMatch(items) {
      for (const name of names) {
        const matches = items.filter(item => regionKey(item.textContent) === name);
        if (matches.length) return matches.length === 1 ? matches[0] : undefined;
      }
    }
    if (nativeSelect && visible(nativeSelect)) {
      const option = findMatch([...nativeSelect.options].filter(item => !item.disabled));
      if (!option) throw new Error('В списке регионов РТ нет единственного варианта «' + region + '».');
      if (nativeSelect.value !== option.value) {
        nativeSelect.value = option.value;
        nativeSelect.dispatchEvent(new Event('input', { bubbles: true }));
        nativeSelect.dispatchEvent(new Event('change', { bubbles: true }));
        return true;
      }
      return;
    }
    if (!input) throw new Error('Поле «Регион» на странице РТ не найдено.');
    if (names.includes(regionKey(input.value))) return;
    const openTree = () => Array.from(document.querySelectorAll('.combo-tree')).find(visible);
    if (!openTree()) {
      input.focus();
      input.click();
      if (!openTree()) await new Promise((resolve) => setTimeout(resolve, 150));
      if (!openTree()) input.parentElement.querySelector('.dropdown_arrow')?.click();
    }
    const tree = await waitFor(openTree, 'Дерево регионов РТ не открылось.');
    const findRegion = () => findMatch([...tree.querySelectorAll('a')].filter(visible));
    if (!findRegion()) {
      const branches = Array.from(tree.querySelectorAll('ul.itemlist-0-0 > li'));
      const farEast = normalize(region) === 'приморский край'
        ? branches.find((branch) => normalize(branch.querySelector(':scope > span')?.textContent ?? '') === 'дальний восток')
        : undefined;
      const toExpand = farEast ? [farEast] : branches;
      for (const branch of toExpand) {
        branch.querySelector(':scope > .expandable-hitarea, :scope > .lastExpandable-hitarea')?.click();
      }
    }
    const item = await waitFor(findRegion, 'Не удалось найти «' + region + '» в раскрытом дереве регионов РТ.');
    item.click();
    await waitFor(() => names.includes(regionKey(document.querySelector(regionSelector)?.value ?? '')),
      'РТ не подтвердил выбор региона.');
    return true;
  }

  function chooseSalesChannel() {
    const label = [...document.querySelectorAll('label')].find(item =>
      normalize(item.textContent).replace(/\s*\*$/u, '') === 'канал продаж');
    const select = label?.control?.matches('select') ? label.control
      : label?.parentElement.querySelector('select') ??
        document.querySelector('select[name="salesChannel"], select[name="salesChannelId"]');
    if (!select || select.disabled) return;
    const current = select.selectedOptions[0];
    if (select.value && select.value !== '0' && current && !/выберите канал/iu.test(current.textContent)) return;
    const dealer = [...select.options].find(option =>
      !option.disabled && /^интернет[\s-]+дилер$/iu.test(option.textContent.trim()));
    if (!dealer) return;
    select.value = dealer.value;
    select.dispatchEvent(new Event('input', { bubbles: true }));
    select.dispatchEvent(new Event('change', { bubbles: true }));
  }

  async function chooseOrganization(reselect = false, region) {
    const namePattern = /^ооо\s+онлайн\s+сервисы(?:\s*\/|$)/iu;
    const branchKey = (name) => regionKey(name).replace(/^республика\s+/u, '')
      .replace(/\s+(?:область|край|автономный округ)$/u, '');
    const expectedBranch = branchKey(region ?? document.querySelector(regionSelector)?.value ?? '');
    const organizationBranch = name => branchKey(name.split('/').slice(1).join('/'));
    const selected = () => [...document.querySelectorAll('#vueOrg input:not([type="hidden"])')]
      .some(input => visible(input) && namePattern.test(input.value.trim()));
    if (!reselect && selected()) return;

    const activeModal = () => {
      const known = Array.from(document.querySelectorAll('.org-tree-modal')).find(visible);
      if (known) return known;

      const title = Array.from(document.querySelectorAll('p, h1, h2, h3, [role="heading"]'))
        .find((element) => visible(element) && normalize(element.textContent) === 'выбор организации');
      for (let box = title?.parentElement; box && box !== document.body; box = box.parentElement) {
        if (box.querySelector('a.classHrefEnabledOrg, .classArrow, .trClassTable')) return box;
      }
    };
    if (!activeModal()) {
      const icon = await waitFor(() => Array.from(document.querySelectorAll(
        '#vueOrg img[alt="Открыть список организаций"], #vueOrg img.ico-org-tree-modal',
      )).find(visible), 'Значок дерева организаций недоступен после выбора региона.');
      clickControl(icon);
    }
    const modal = await waitFor(activeModal, 'Окно «Выбор организации» не обнаружено. Если оно уже появилось, выберите организацию вручную и повторите вставку.', 15000);

    const expanded = new WeakSet();
    const item = await waitFor(() => {
      const currentModal = Array.from(document.querySelectorAll('.org-tree-modal')).find(visible) ?? modal;
      for (const arrow of currentModal.querySelectorAll('.classArrow.fa-caret-right')) {
        if (!visible(arrow) || expanded.has(arrow)) continue;
        expanded.add(arrow);
        clickControl(arrow);
        return;
      }

      const matches = Array.from(currentModal.querySelectorAll('a.classHrefEnabledOrg'))
        .filter((element) => visible(element) && namePattern.test(element.textContent.trim()));
      const regional = matches.filter(element => expectedBranch &&
        organizationBranch(element.textContent) === expectedBranch);
      const branches = matches.filter(element => organizationBranch(element.textContent));
      // The parent organization can be selectable alongside its regional branches.
      const candidates = regional.length ? regional : branches.length ? branches : matches;
      if (candidates.length && candidates.every(element =>
        normalize(element.textContent) === normalize(candidates[0].textContent))) {
        return candidates.find(element => element.closest('.trClassTableSelected')) ?? candidates[0];
      }
    }, 'Не удалось выбрать «ООО Онлайн Сервисы» в открытом дереве РТ.');
    clickControl(item);
    await waitFor(() => !activeModal() && selected(),
      'РТ не подтвердил «ООО Онлайн Сервисы»: после выбора проверьте поле «Организация» и канал продаж.');
  }

  function clickControl(element) {
    element.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }));
    element.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, button: 0 }));
    element.click();
  }

  function writeField(input, value) {
    input.focus();
    input.value = value;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new KeyboardEvent('keyup', { bubbles: true, key: value.at(-1) ?? '' }));
  }

  const localityPrefix = 'г\\.|город|с\\.|село|п\\.|поселок|д\\.|деревня|пгт\\.?|с/с\\.?|сельсовет';
  const cityPrefix = new RegExp('^(' + localityPrefix + ')\\s+', 'u');
  const cityKey = value => normalize(value).replace(cityPrefix, '');
  const localityType = value => {
    const prefix = normalize(value).match(cityPrefix)?.[1];
    return ({ 'г.': 'город', 'с.': 'село', 'п.': 'поселок', 'д.': 'деревня', 'пгт.': 'пгт', 'с/с': 'сельсовет', 'с/с.': 'сельсовет' })[prefix] ?? prefix;
  };
  function suggestionLabel(item) {
    const lines = (item.innerText ?? '').split(/\r?\n/u).map(line => line.trim()).filter(Boolean);
    if (lines.length > 1 && item.querySelector('.parent')) return lines[0];
    const label = item.querySelector('.text')?.textContent.trim();
    if (label) return label;
    if (lines.length > 1) return lines[0];
    const full = (item.textContent ?? '').trim();
    const parent = item.querySelector('.parent')?.textContent.trim();
    return parent && full !== parent && full.endsWith(parent)
      ? full.slice(0, -parent.length).trim() : full;
  }

  function isAddressSuggestion(item) {
    const label = suggestionLabel(item);
    return Boolean(label) && !/^(?:для поиска нажмите|ид[её]т поиск|поиск\.\.\.|загрузка|нет результатов|не выбран регион|не выбрана улица|ничего не найдено|совпадений не найдено)/iu.test(label);
  }

  function chooseLocalityMatch(matches, value) {
    if (cityKey(value) === 'санкт-петербург') {
      const standard = matches.filter(item => suggestionLabel(item).trim().replace(cityPrefix, '') === 'Санкт-Петербург');
      return standard.length === 1 ? standard[0] : undefined;
    }
    const type = localityType(value);
    if (!type) matches = matches.filter(item => localityType(suggestionLabel(item)) !== 'сельсовет');
    if (!type && matches.length === 1) return matches[0];
    const typed = matches.filter(item => localityType(suggestionLabel(item)) === (type || 'город'));
    if (typed.length === 1) return typed[0];
    const name = label => label.trim().replace(cityPrefix, '');
    const exact = typed.filter(item => name(suggestionLabel(item)) === name(value));
    return exact.length === 1 ? exact[0] : undefined;
  }
  const streetTypePattern = 'ул\\.?|улица|пр-кт\\.?|пр-т\\.?|просп\\.?|проспект|пер\\.?|переулок|ш\\.?|шоссе|пр-д\\.?|проезд|б-р\\.?|бул\\.?|бульвар|пл\\.?|площадь|наб\\.?|набережная|туп\\.?|тупик|аллея';
  const streetPrefix = new RegExp('^(' + streetTypePattern + ')\\s+', 'iu');
  const streetSuffix = new RegExp('\\s+(' + streetTypePattern + ')$', 'iu');
  const streetSearchText = value => {
    const name = value.trim().replace(streetPrefix, '').replace(streetSuffix, '');
    return name.replace(/(?:\s+\([^()]+\))+$/u, '').trim() || name;
  };
  function streetType(value) {
    const text = normalize(value);
    const type = (text.match(streetPrefix)?.[1] ?? text.match(streetSuffix)?.[1])?.replace(/\.$/u, '');
    return ({
      'ул': 'улица', 'пр-кт': 'проспект', 'пр-т': 'проспект', 'просп': 'проспект',
      'пер': 'переулок', 'ш': 'шоссе', 'пр-д': 'проезд', 'б-р': 'бульвар', 'бул': 'бульвар',
      'пл': 'площадь', 'наб': 'набережная', 'туп': 'тупик',
    })[type] ?? type;
  }
  const streetKey = value => normalize(streetSearchText(value));
  const houseKey = (value) => normalize(value).replace(/^д(?:ом)?\.?\s*/u, '')
    .replace(/\s+(?:к(?:орп(?:ус)?)?|стр(?:оение)?)\.?\s*(?=\d)/gu, ' ')
    .replace(/(?<=\d[\p{L}]?)\s*\/\s*(?=\d)/gu, ' ')
    .replace(/^(\d+)\s+(\p{L})(?=\s|$)/u, '$1$2')
    .replace(/^(\d+)([abcehkmoptxy])(?=\s|$)/u, (_, number, letter) =>
      number + 'авсенкмортху'['abcehkmoptxy'.indexOf(letter)]);

  function houseSuggestionLabel(item) {
    const label = suggestionLabel(item).trim();
    const corpus = item.querySelector('.corpus')?.textContent.trim();
    const building = item.querySelector('.building')?.textContent.trim();
    if (corpus || building) return [label, corpus, building].filter(Boolean).join(' ');
    const full = (item.innerText ?? item.textContent ?? '').trim();
    const trailing = full.startsWith(label) ? full.slice(label.length).trim() : '';
    const suffix = trailing || item.querySelector('.parent')?.textContent.trim();
    return suffix && /^(?:к(?:орп(?:ус)?)?\.?\s*)?\d+[\p{L}]?$/iu.test(suffix)
      && !houseKey(label).includes(' ') ? label + ' ' + suffix : label;
  }

  function streetSuggestionCity(item, includeType = false) {
    const parent = normalize(item.querySelector('.parent')?.textContent ?? '');
    const streetStart = parent.search(new RegExp('\\s+(?:' + streetTypePattern + ')\\s+', 'u'));
    const locality = streetStart < 0 ? parent : parent.slice(0, streetStart);
    const markers = Array.from(locality.matchAll(new RegExp('(?:^|\\s)(?:' + localityPrefix + ')\\s+', 'gu')));
    const marker = markers.at(-1);
    return marker ? locality.slice(marker.index + (includeType ? 0 : marker[0].length)).trim() : '';
  }

  function pressAddressEnter(input, events = ['keydown', 'keypress', 'keyup']) {
    input.focus();
    for (const type of events) {
      const enter = new KeyboardEvent(type, { bubbles: true, cancelable: true, key: 'Enter', code: 'Enter' });
      Object.defineProperties(enter, { keyCode: { value: 13 }, which: { value: 13 } });
      input.dispatchEvent(enter);
    }
  }

  async function chooseAddressField(field, value, key, city, searchText, status, localitySearch, regionalSearch = false, automaticOnly = false) {
    const selector = '.suggestion-list li';
    const query = searchText ?? (field === 'street' ? streetSearchText(value)
      : field === 'city' ? value.trim().replace(cityPrefix, '') : value);
    const strictPetersburg = field === 'city' && cityKey(value) === 'санкт-петербург';
    const requiredType = field === 'street' ? streetType(value) : undefined;
    let activeInput;
    let old = new Map();
    let attempts = 0;
    let nextEnterAt = 0;
    let seenLabels = '';

    let item;
    try {
      item = await waitFor(() => {
      const current = addressField(field);
      if (!current || current.matches(':disabled') || !visible(current)) {
        activeInput = undefined;
        return;
      }
      if (current !== activeInput || (!current.value && query)) {
        activeInput = current;
        old = new Map(current.value === query ? [] : [...current.parentElement.querySelectorAll(selector)]
          .filter(visible).map(option => [option, option.textContent]));
        if (current.value !== query) writeField(current, query);
        attempts = 0;
        nextEnterAt = Date.now() + 120;
        return;
      }
      const visibleRows = [...current.parentElement.querySelectorAll(selector)].filter(visible);
      const loading = visibleRows.some(element => /^ид[её]т поиск/iu.test(suggestionLabel(element)));
      const visibleOptions = visibleRows.filter(isAddressSuggestion);
      seenLabels = visibleOptions.slice(0, 4).map(suggestionLabel).join(' / ');
      if (attempts && current.value === query && !loading && !visibleOptions.length &&
          visibleRows.some(row => old.get(row) !== row.textContent &&
            /^(?:нет результатов|ничего не найдено|совпадений не найдено)$/iu.test(suggestionLabel(row)))) {
        throw new Error('РТ не нашёл «' + value + '» в справочнике.');
      }
      const options = visibleOptions.filter(element => old.get(element) !== element.textContent ||
        (field === 'city' && current.value === query && cityKey(suggestionLabel(element)) === cityKey(value)));
      if (current.value === query && !loading && !visibleOptions.length &&
          attempts < 5 && Date.now() >= nextEnterAt) {
        attempts++;
        nextEnterAt = Date.now() + 650;
        const searchEvents = ['keydown', 'keyup', 'keypress'];
        pressAddressEnter(current, field === 'city' ? undefined : [searchEvents[(attempts - 1) % searchEvents.length]]);
        return;
      }
      if (field === 'city' && options.length === 1 && !strictPetersburg && !localitySearch &&
          localityType(suggestionLabel(options[0])) !== 'сельсовет' &&
          (!localityType(value) || localityType(suggestionLabel(options[0])) === localityType(value))) return options[0];
      const matches = options.filter((element) =>
        key(field === 'house' ? houseSuggestionLabel(element) : suggestionLabel(element)) === key(value),
      );
      if (field === 'city') {
        const preferred = chooseLocalityMatch(matches, value);
        if (!localitySearch) return preferred;
        const identity = option => normalize(suggestionLabel(option)) + '|' +
          normalize(option.querySelector('.parent')?.textContent ?? '');
        const ordered = matches.sort((a, b) => Number(b === preferred) - Number(a === preferred) ||
          Number(localityType(suggestionLabel(b)) === localityType(value)) -
          Number(localityType(suggestionLabel(a)) === localityType(value)) ||
          Number(localityType(suggestionLabel(a)) === 'сельсовет') -
          Number(localityType(suggestionLabel(b)) === 'сельсовет'));
        localitySearch.count = Math.max(localitySearch.count, new Set(ordered.map(identity)).size);
        const next = ordered.find(option => !localitySearch.tried.has(identity(option)));
        if (next) localitySearch.tried.add(identity(next));
        else if (options.length) throw new Error('РТ не нашёл других одноимённых населённых пунктов.');
        return next;
      }
      if (field !== 'street') return matches.length === 1 && matches[0];
      const expectedCity = city ? cityKey(city) : '';
      const local = matches.filter((element) => {
        const locality = streetSuggestionCity(element);
        return Boolean(expectedCity) && (locality === expectedCity ||
          (/^тер(?:ритория)?\.?\s/u.test(expectedCity) && locality.endsWith(' ' + expectedCity)));
      });
      const candidates = regionalSearch ? matches
        : local.length ? local : matches.filter(option => !streetSuggestionCity(option));
      const typed = requiredType ? candidates.filter(option => streetType(suggestionLabel(option)) === requiredType) : [];
      const ranked = typed.length ? typed : candidates;
      const inLocality = ranked.filter(option => local.includes(option));
      const best = inLocality.length ? inLocality : ranked;
      if (best.length === 1) return best[0];
      if (regionalSearch && !loading && visibleOptions.length === 1 && options.length === 1) {
        return options[0];
      }
      if (best.length > 1 || (options.length && !loading)) {
        throw new Error('РТ не смог однозначно подобрать «' + value + '».');
      }
      }, 'За 20 секунд не удалось выбрать «' + value + '».', 20000);
    } catch (error) {
      const failure = new Error(error.message + (seenLabels ? ' Варианты РТ: ' + seenLabels : ' Скрипт не увидел список подсказок.'));
      if (!seenLabels && /^РТ не нашёл/u.test(error.message)) {
        failure.message = error.message;
      }
      throw failure;
    }
    const selectedLabel = field === 'house' ? value : suggestionLabel(item).trim();
    const clickSuggestion = () => {
      item.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
      item.dispatchEvent(new MouseEvent('mousemove', { bubbles: true }));
      if (!item.classList.contains('active') && field !== 'house') return;
      item.click();
    };
    clickSuggestion();
    const retryAt = Date.now() + 500;
    let retried = false;
    const confirmed = () => {
      const current = addressField(field);
      if (field === 'street' && (!current || streetType(current.value) !== streetType(selectedLabel))) return false;
      if (field === 'street') {
        const streetId = current?.parentElement.querySelector('.suggestStreetId')?.value.trim();
        if (streetId && key(current.value) === key(selectedLabel)) return true;
      }
      if (strictPetersburg && selectedLabel.replace(cityPrefix, '') === 'Санкт-Петербург' &&
          current?.value.trim().replace(cityPrefix, '') !== 'Санкт-Петербург') return false;
      if (strictPetersburg && !current.parentElement.querySelector('.suggestCityId')?.value.trim()) return false;
      if (field === 'city' && current && localityType(selectedLabel) !== localityType(current.value)) return false;
      return current && key(current.value) === key(selectedLabel) &&
        ![...current.parentElement.querySelectorAll(selector)]
          .some(element => visible(element) && isAddressSuggestion(element));
    };
    try {
      await waitFor(() => {
      const current = addressField(field);
      if (!retried && Date.now() >= retryAt && item.isConnected && visible(item) &&
          current?.value === query && current.parentElement.contains(item)) {
        retried = true;
        if (field !== 'house' && item.classList.contains('active')) pressAddressEnter(current);
        else clickSuggestion();
        return;
      }
        return confirmed();
      }, 'РТ не подтвердил выбор «' + value + '» из справочника.', status ? 2500 : 20000);
    } catch (error) {
      if (!status || automaticOnly) throw error;
      status.textContent = 'Выберите «' + selectedLabel + '» в списке РТ. Затем заполнение продолжится.';
      await waitFor(() => {
        const current = addressField(field);
        return confirmed() && (field !== 'city' ||
          current?.parentElement.querySelector('.suggestCityId')?.value.trim());
      }, 'РТ не подтвердил выбор «' + value + '» из справочника.', 60000);
      status.textContent = 'Подсказка выбрана. Продолжаю заполнение адреса…';
    }
    return selectedLabel;
  }

  function confirmedAddressCheck() {
    const house = addressField('house');
    const check = [...document.querySelectorAll('input[type="button"][name="checkConnPosibility"]')]
      .find(element => visible(element) && !element.matches(':disabled'));
    if (!house || !check) return;
    for (let section = house.parentElement; section && section !== document.body; section = section.parentElement) {
      if (section.contains(check) && /адрес выбран из справочника/iu.test(section.innerText)) return check;
    }
  }

  async function setNewAccountForNorthwest() {
    const nativeSelect = nativeRegionSelect();
    const label = visible(nativeSelect) ? nativeSelect.selectedOptions[0]?.textContent
      : document.querySelector(regionSelector)?.value;
    const region = regionKey(label ?? '');
    const canonicalRegion = regionDirectory.get(region)?.[0];
    if (!northwestRegions.has(region) && !northwestRegions.has(regionKey(canonicalRegion ?? ''))) return;

    const findCheckbox = () => document.querySelector('input[type="checkbox"][data-field="new-pers-account"]');
    const checkbox = await waitFor(() => {
      const input = findCheckbox();
      return visible(input?.closest('label')) && !input.matches(':disabled') ? input : undefined;
    }, 'В РТ недоступна галочка «Новый лицевой счёт». Проверьте её перед запуском ТхВ.');
    if (!checkbox.checked) checkbox.click();
    await waitFor(() => findCheckbox()?.checked,
      'РТ не установил галочку «Новый лицевой счёт». Отметьте её перед запуском ТхВ.');
  }

  function mount() {
    if (document.getElementById('adviser-rt-paste')) return;
    const panel = document.createElement('div');
    panel.style.cssText = 'position:fixed;right:16px;bottom:16px;z-index:1000;background:white;padding:8px;max-width:320px';
    const button = document.createElement('button');
    button.id = 'adviser-rt-paste';
    button.type = 'button';
    button.textContent = 'Вставить адрес';
    button.style.cssText = 'margin:8px 0;padding:5px 10px;cursor:pointer';
    const status = document.createElement('span');
    status.setAttribute('role', 'status');
    status.style.cssText = 'margin-left:8px;color:#8b1b1b';
    button.addEventListener('click', async () => {
      status.textContent = 'Читаю адрес из буфера…';
      button.disabled = true;
      try {
        let copied;
        let timeout;
        try {
          copied = await Promise.race([
            navigator.clipboard.readText(),
            new Promise((_, reject) => {
              timeout = setTimeout(() => reject(new Error('Буфер недоступен.')), 5000);
            }),
          ]);
        } catch {
          copied = window.prompt('Вставьте адрес, скопированный из Advisor.');
        } finally {
          clearTimeout(timeout);
        }
        if (!copied) {
          status.textContent = 'Адрес из Advisor не получен.';
          return;
        }
        const address = parseAddress(copied);
        status.textContent = 'Выбираю регион для «' + (address.city || address.region) + '»…';
        const regionChanged = await chooseRegion(address.region, address.city, address.territory);
        chooseSalesChannel();
        status.textContent = 'Выбираю организацию «ООО Онлайн Сервисы»…';
        await chooseOrganization(regionChanged, address.region);
        status.textContent = 'Заполняю адрес…';
        const localitySearch = { count: 0, tried: new Set() };
        let usedRegionalSearch = false;
        try {
          if (!address.city) throw new Error('В адресе Advisor не указан населённый пункт.');
          while (true) {
            const cityField = addressField('city');
            if (cityField && localitySearch.tried.size) writeField(cityField, '');
            const triedBefore = localitySearch.tried.size;
            try {
              const selectedCity = await chooseAddressField('city', address.city, cityKey, undefined,
                undefined, status, localitySearch, false, true);
              await chooseAddressField('street', address.street, streetKey, selectedCity, undefined,
                status, undefined, false, true);
              await chooseAddressField('house', address.house, houseKey, undefined, address.houseQuery,
                status, undefined, false, true);
              break;
            } catch (error) {
              if (localitySearch.tried.size === triedBefore || localitySearch.tried.size >= localitySearch.count) throw error;
              status.textContent = 'Проверяю следующий одноимённый населённый пункт…';
            }
          }
        } catch (error) {
          const cityField = addressField('city');
          if (!cityField || cityField.matches(':disabled')) throw error;
          status.textContent = 'Ищу улицу по региону без предварительного выбора населённого пункта…';
          writeField(cityField, '');
          const streetField = addressField('street');
          if (streetField && !streetField.matches(':disabled')) writeField(streetField, '');
          try {
            await chooseAddressField('street', address.street, streetKey, address.regionCity || address.city, undefined,
              status, undefined, true, true);
            await chooseAddressField('house', address.house, houseKey, undefined, address.houseQuery,
              status, undefined, false, true);
          } catch (searchError) {
            throw new Error(searchError.message + ' Выберите нужный вариант из подсказок РТ вручную.');
          }
          usedRegionalSearch = true;
        }
        const flat = addressField('flat');
        if (address.apartment && (!flat || flat.disabled)) throw new Error('РТ не открыл поле квартиры. Проверьте выбранный дом.');
        if (address.apartment) {
          writeField(flat, address.apartment);
          flat.dispatchEvent(new Event('change', { bubbles: true }));
          flat.blur();
        }
        await chooseOrganization();
        status.textContent = 'Жду подтверждения «Адрес выбран из справочника»…';
        await waitFor(confirmedAddressCheck,
          'РТ не показал «Адрес выбран из справочника» или кнопка «Проверить» недоступна.');
        await setNewAccountForNorthwest();
        const check = await waitFor(confirmedAddressCheck, 'Кнопка «Проверить» недоступна.');
        check.click();
        status.textContent = usedRegionalSearch
          ? 'Адрес выбран через поиск улицы по региону. Проверка ТхВ запущена.'
          : 'Проверка ТхВ запущена.';
      } catch (error) {
        status.textContent = error.message;
      } finally {
        button.disabled = false;
      }
    });
    panel.append(button, status);
    document.body.append(panel);
  }

  function readContact(label) {
    const clean = text => normalize(text.replace(/\s*\*\s*$/u, ''));
    const control = [...document.querySelectorAll('label')].find(item =>
      item.control && visible(item.control) && clean(item.textContent) === clean(label));
    return control?.control.value.trim() || '';
  }

  function rtPromoDuration(sources) {
    const periods = new Set();
    for (const source of sources) {
      const normalized = normalize(source);
      if (/перв(?:ый|ого) месяц/u.test(normalized)) periods.add('первый месяц');
      const match = normalized.match(/(?:первые\s+|(?:акци[яию]|скидк[аиу]|бесплатно|период акции|льготный период)\s*[:—-]?\s*(?:(?:на|действует|в течение)\s+)*)(\d+)\s*(месяц(?:а|ев)?|мес\.?|день|дня|дней|дн\.?)(?!\p{L})/u);
      if (!match || Number(match[1]) < 1) continue;
      const count = Number(match[1]);
      if (match[2].startsWith('мес')) {
        const ending = count % 100 >= 11 && count % 100 <= 14 ? 'месяцев'
          : count % 10 === 1 ? 'месяц' : count % 10 >= 2 && count % 10 <= 4 ? 'месяца' : 'месяцев';
        periods.add(count === 1 ? 'первый месяц' : 'первые ' + count + ' ' + ending);
      } else {
        const ending = count % 100 >= 11 && count % 100 <= 14 ? 'дней'
          : count % 10 === 1 ? 'день' : count % 10 >= 2 && count % 10 <= 4 ? 'дня' : 'дней';
        periods.add(count === 1 ? 'первый день' : 'первые ' + count + ' ' + ending);
      }
    }
    return periods.size === 1 ? [...periods][0] : '';
  }

  function earliestRtCalendarDate(calendar) {
    const activePeriod = calendar.querySelector('#header input.btn-type-4');
    const [start, end] = activePeriod?.value.match(/\d{4}-\d{2}-\d{2}/gu) ?? [];
    const table = calendar.querySelector('table');
    if (!start || !end || !table) return '';

    // Match the day/month headers to dates in the active range, including across New Year.
    const datesByDay = new Map();
    const first = Date.parse(start);
    const last = Date.parse(end);
    for (let day = first; day <= last && day < first + 14 * 86400000; day += 86400000) {
      const date = new Date(day).toISOString().slice(0, 10);
      datesByDay.set(date.slice(8) + '.' + date.slice(5, 7), date);
    }
    const columns = [...table.querySelectorAll('thead th')].map(cell => {
      const day = cell.textContent.match(/(\d{1,2})\.(\d{1,2})\s*$/u);
      return day ? datesByDay.get(day[1].padStart(2, '0') + '.' + day[2].padStart(2, '0')) : undefined;
    });
    let earliest = '';
    for (const row of table.querySelectorAll('tbody tr')) {
      let column = 0;
      for (const cell of row.cells) {
        if (/\b\d{1,2}:\d{2}\s*[-–—]\s*\d{1,2}:\d{2}\b/u.test(cell.textContent) &&
            !cell.matches('.disabled, [aria-disabled="true"]') &&
            !cell.querySelector(':disabled, [aria-disabled="true"]')) {
          const date = columns[column];
          if (date && (!earliest || date < earliest)) earliest = date;
        }
        column += cell.colSpan;
      }
    }
    return earliest;
  }

  const rtScheduleAddress = () => ['city', 'street', 'house', 'flat'].map(field => addressField(field)?.value ?? '').join('|');
  let rtCalendarDates;

  function captureRtCalendar() {
    const calendar = document.querySelector('.timeslotsModal #vueTimeTable');
    if (!visible(calendar)) return;
    const earliest = earliestRtCalendarDate(calendar);
    if (!earliest) return;
    const address = rtScheduleAddress();
    if (rtCalendarDates?.address !== address || earliest < rtCalendarDates.earliest) {
      rtCalendarDates = { address, earliest };
    }
  }

  function readRtOrder(offer) {
    const name = ['Фамилия', 'Имя', 'Отчество'].map(readContact).filter(Boolean).join(' ');
    const phone = normalizePhone(readContact('Доп. телефон'));
    const date = selector => {
      const value = document.querySelector(selector)?.value.trim().replace(/^(\d{2})\.(\d{2})\.(\d{4})$/u, '$3-$2-$1');
      return /^\d{4}-\d{2}-\d{2}$/u.test(value ?? '') ? value : '';
    };
    const selected = date('[name="agree-date"]');
    const wish = date('[data-field="wish-date"]');
    const times = ['#agreeConnectionTimeBegin', '#agreeConnectionTimeEnd'].map(selector =>
      document.querySelector(selector)?.selectedOptions[0]?.dataset.time?.slice(0, 5));
    const configurator = offer ?? document.querySelector('[data-testid="configurator"]');
    const cart = document.querySelector('[data-testid="cart"]');
    const text = (root, id) => root?.querySelector('[data-testid="' + id + '"]')?.textContent.trim() || '';
    const rawTitle = offer ? text(offer, 'offer-name')
      : text(configurator, 'configurator-offer-title') || text(cart, 'cart-item-name');
    const title = cleanRtTariffTitle(rawTitle);
    const earliest = rtCalendarDates?.address === rtScheduleAddress() ? rtCalendarDates.earliest : '';
    const details = { name, phone, earliest, selected };
    if (!title || normalize(title) === 'просмотр корзины') return { details };

    const optionRows = (root) => [...(root?.querySelectorAll('[data-testid="option"]') ?? [])]
      .filter(row => row.querySelector('[data-testid="option-toggle-enable"] input:checked, .wc-toggle__label_checked'));
    const properties = (root, ids) => [...new Set(optionRows(root)
      .flatMap(row => ids.map(id => text(row, id)).filter(Boolean)))];
    const summaries = [...(configurator?.querySelectorAll('[data-testid="product-blocks-info"]') ?? [])]
      .map(element => element.textContent.trim());
    const internet = summaries.find(value => /\d+\s*(?:мбит|гбит)\/с/iu.test(value));
    const speed = internet?.match(/\d+\s*(?:мбит|гбит)\/с/iu)?.[0] ||
      properties(configurator, ['option-Скорость']).find(value => /мбит|гбит/iu.test(value));
    const sim = properties(configurator, ['option-Объем пакета минут', 'option-Количество SMS', 'option-Объем трафика']);
    const channelCount = properties(configurator, ['option-Количество каналов'])[0];
    const technology = internet?.match(/\b(?:x?PON|FTT[bхx]|x?DSL)\b/iu)?.[0] ||
      properties(configurator, ['option-Технология']).find(value => /PON|FTT[bхx]|DSL/iu.test(value));
    const family = normalize(title);
    const television = /^(?:технологии выгоды|игровой пакет 2\.0|комбо игровой|технологии развлечения)/u.test(family);
    const mobile = /^(?:технологии выгоды|игровой пакет 2\.0|комбо игровой.*4\s*в\s*1|технологии развлечения 2\.0|технологии общения|технологии доступа 2\.0)/u.test(family);
    const cartOffer = [...(cart?.querySelectorAll('[data-testid^="cart-item--"]') ?? [])]
      .find(item => normalize(text(item, 'cart-item-name')) === normalize(rawTitle));
    const cartItems = [...(cartOffer?.querySelectorAll('[data-testid^="cart-item-option--"]') ?? [])];
    const amount = value => {
      const normalized = value.trim().replace(/\s*₽.*$/u, '').replace(/\s/gu, '').replace(',', '.');
      return /^\d+(?:\.\d+)?$/u.test(normalized) ? Number(normalized) : undefined;
    };
    const rub = value => value === undefined ? '' : value.toLocaleString('ru-RU') + ' ₽';
    const equipment = pattern => {
      const item = cartItems.find(row => pattern.test(text(row, 'cart-item-option-name')));
      const headings = [...(configurator?.querySelectorAll('button[data-testid^="group-options--"]') ?? [])]
        .filter(heading => pattern.test(heading.textContent.trim()));
      const groups = headings.map(heading => heading.closest('.wc-base-group-row--wrapper'));
      const activeGroup = groups.find(group => group?.querySelector(
        ':scope > [data-testid="group-options-self"] [data-testid="group-toggle-enable"] input:checked, ' +
        ':scope > [data-testid="group-options-self"] [data-testid="group-toggle-enable"] .wc-toggle__label_checked'));
      if (!item && !activeGroup) return { mode: 'Отказ', payment: 0 };
      const [ownership] = properties(activeGroup, ['option-Вид владения']);
      const [model] = properties(activeGroup, ['option-Конфигурация']);
      const optionPrice = (id) => {
        const groupPrice = activeGroup?.querySelector(':scope > [data-testid="group-options-self"] [data-testid="group-price"]');
        const itemPrice = groupPrice?.querySelector('[data-testid="' + id + '"]');
        return text(itemPrice, 'price-item-value') || properties(activeGroup, [id])[0];
      };
      const purchase = amount(text(item, 'cart-item-option-price-one-time') || optionPrice('price-item-oneTime') || '');
      const monthly = amount(text(item, 'cart-item-option-price-recurring') || optionPrice('price-item-recurringMonth') || '');
      const mode = /рассроч/iu.test(ownership) ? 'рассрочка' : /аренд/iu.test(ownership) ? 'аренда'
        : /продаж|покупк|выкуп/iu.test(ownership) || purchase > 0 ? 'покупка' : '';
      const payment = mode === 'покупка' ? purchase : monthly;
      const label = model || text(item, 'cart-item-option-name') || headings[0]?.textContent.trim();
      return { mode, payment, summary: [label, ownership || mode,
        rub(payment) && (mode === 'покупка' ? rub(payment) : rub(payment) + '/мес')].filter(Boolean).join(', ') };
    };
    const router = equipment(/^(?:роутер|оптический модем|маршрутизатор)/iu);
    const box = equipment(/^(?:универсальная\s+)?тв[-–—\s]+приставка(?:\s|$)/iu);
    details.router = router.mode;
    details.tvBox = box.mode;
    const mnpPattern = /\bMNP\b|МНП|перенос номера/iu;
    const mnp = cartOffer
      ? cartItems.filter(item => mnpPattern.test(text(item, 'cart-item-option-name'))).length
      : optionRows(offer).filter(row => mnpPattern.test(text(row, 'option-Вид номера MVNO'))).length;
    if (cartOffer || offer?.querySelector('[data-testid="option-Вид номера MVNO"]')) details.mnp = mnp;
    const products = [...(configurator?.querySelectorAll('[data-testid="product"]') ?? [])];
    const internetProduct = products.find(product => /интернет/iu.test(text(product, 'product-name')));
    const bundleProduct = products.find(product => /^конвергент$/iu.test(text(product, 'product-name'))) ?? internetProduct;
    const productPrice = bundleProduct?.querySelector('[data-testid="product-price-recurring-month"]');
    const recurringField = cartOffer?.querySelector('[data-testid="cart-item-price-recurring"]');
    const oldPrice = recurringField?.querySelector('del, s, [data-testid="price-item-value-old"], [data-testid="product-price-old-value"]');
    const currentPrice = recurringField?.cloneNode(true);
    if (oldPrice) currentPrice.querySelector('del, s, [data-testid="price-item-value-old"], [data-testid="product-price-old-value"]').remove();
    const productOldPrice = text(productPrice, 'product-price-old-value');
    const recurring = amount(text(productPrice, 'product-price-value') || currentPrice?.textContent.trim() || '');
    const standardPrice = productOldPrice || oldPrice ? amount(productOldPrice || oldPrice.textContent.trim()) : recurring;
    const promoSources = [productPrice, recurringField,
      configurator?.querySelector('[data-testid="offer-tag"], [data-testid="configurator-offer-tag"]')];
    const promoDuration = rtPromoDuration(promoSources.filter(Boolean).flatMap(element => [
      element.textContent || '',
      ...[element, ...element.querySelectorAll('[title], [aria-label]')].flatMap(label =>
        [label.getAttribute('title'), label.getAttribute('aria-label')].filter(Boolean)),
    ]));
    const tariffPrice = promoDuration && recurring !== undefined && standardPrice > recurring
      ? promoDuration + ' ' + rub(recurring) + (promoDuration === 'первый месяц' ? '' : '/мес') +
        ', дальше ' + rub(standardPrice) + '/мес'
      : productOldPrice || oldPrice ? [rub(recurring) && 'по акции ' + rub(recurring) + '/мес',
      rub(standardPrice) && 'без акции ' + rub(standardPrice) + '/мес'].filter(Boolean).join(', ')
      : rub(recurring) && rub(recurring) + '/мес';
    const connection = amount(text(cartOffer, 'cart-item-price-one-time'));
    const testDrive = /тест[-\s]драйв/u.test(family);
    const equipmentCosts = [router, box].map(item => testDrive && item.mode === 'аренда' ? 0 : item.payment);
    const costs = [...(testDrive ? [] : [standardPrice, connection]), ...equipmentCosts,
      details.mnp === undefined ? undefined : mnp * 100];
    const starting = costs.every(value => value !== undefined)
      ? rub(costs.reduce((sum, value) => sum + value, 0)) : 'Проверьте стоимость тарифа, подключения и оборудования';
    const slot = selected && times.every(Boolean) ? times.join('–') : '';
    details.comment = [
      'ООО Онлайн Сервисы',
      'Название тарифа: ' + [title, speed].filter(Boolean).join(' '),
      ['Стоимость', tariffPrice],
      ['Пакет каналов', television ? (channelCount || '…') + ' ТВ-каналов и Wink' : ''],
      ['Сим-карта', summaries.find(value => /MVNO|\d+\s+минут/iu.test(value)) || sim.join(', ')],
      ['Оборудование', [router.summary, box.summary].filter(Boolean).join(' / ') || 'Отказ'],
      ['Стоимость подключения', rub(connection)],
      [testDrive ? 'Платёж в день подключения' : 'Стартовый платёж', starting],
      ['Желаемая дата подключения', wish],
      ['Согласованная дата подключения', [selected, slot].filter(Boolean).join(' ')],
      ['Абонент МТС', ''],
      ['Подключение PON/FTTb', technology],
      ['Доп. контактный телефон клиента', phone],
    ].map(line => Array.isArray(line) ? line[0] + ':' + (line[1] ? ' ' + line[1] : '') : line).join('\n');
    return { details, tariff: { name: title, speed, monthlyPrice: standardPrice }, switches: { tv: television, mobile } };
  }

  const rtOffers = () => [...document.querySelectorAll('[data-testid="configurator"] [data-testid="offer"]')]
    .filter(offer => offer.querySelector('[data-testid="offer-name"]'));
  const readRtOrders = () => {
    const offers = rtOffers();
    return offers.length ? offers.map(offer => readRtOrder(offer)) : [readRtOrder()];
  };
  const rtCommentField = () => document.querySelector('textarea#additionalInfo[data-field="additional-info"]');
  let savedRtOrders;
  let selectedRtTariff;
  let lastGeneratedRtComment = '';

  function chooseRtOrder(orders) {
    if (orders.length === 1) return orders[0];
    const answer = window.prompt('Какой тариф использовать?\n' +
      orders.map((order, i) => (i + 1) + '. ' + order.tariff?.name).join('\n'));
    if (answer === null) return;
    const order = /^\d+$/u.test(answer.trim()) && orders[Number(answer) - 1];
    if (!order) window.alert('Укажите номер тарифа из списка.');
    return order;
  }

  function rtOrdersWithComment() {
    const orders = readRtOrders();
    const matching = selectedRtTariff && orders.filter(order =>
      order.tariff?.name === selectedRtTariff.name && order.tariff?.speed === selectedRtTariff.speed);
    const finalComment = rtCommentField()?.value.trim();
    return (matching?.length === 1 ? matching : orders).map(order => ({
      ...order,
      details: {
        ...order.details,
        comment: finalComment && /(?:^|\n)ООО Онлайн Сервисы\r?\nНазвание тарифа:/u.test(finalComment)
          ? finalComment.replace(/^(Название тарифа|Стоимость подключения|Согласованная дата подключения):[^\r\n]*/gmu, (line, label) =>
            order.details.comment?.split('\n').find(value => value.startsWith(label + ':')) ?? line)
          : finalComment || order.details.comment,
      },
    }));
  }

  async function expandRtConfigurator() {
    const expand = document.querySelector('[data-testid="configurator-toggle-expand-all"]');
    if (expand && /^развернуть/iu.test(expand.textContent.trim())) {
      expand.click();
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  }

  function mountRtComment() {
    const save = [...document.querySelectorAll('input.saveOrderBtn, button.saveOrderBtn')].find(visible);
    if (!save || !rtCommentField() || document.getElementById('adviser-rt-fill-comment')) return;
    const button = document.createElement('button');
    button.id = 'adviser-rt-fill-comment';
    button.type = 'button';
    button.className = 'btn-type-1';
    button.textContent = 'Заполнить комментарий';
    button.style.marginInlineStart = '4px';
    const copy = document.createElement('button');
    copy.type = 'button';
    copy.className = 'btn-type-1';
    copy.textContent = 'Скопировать в Advisor без номера';
    copy.style.marginInlineStart = '4px';
    const editor = document.createElement('textarea');
    editor.className = 'tarea-type-2 resize-vertical';
    editor.setAttribute('aria-label', 'Комментарий заявки РТ');
    editor.rows = 8;
    editor.hidden = true;
    editor.style.cssText = 'width:100%;margin-top:8px';
    editor.addEventListener('input', () => {
      const field = rtCommentField();
      if (!field || field.disabled || field.readOnly) return;
      field.value = editor.value;
      field.dispatchEvent(new Event('input', { bubbles: true }));
      field.dispatchEvent(new Event('change', { bubbles: true }));
    });
    button.addEventListener('click', async () => {
      await expandRtConfigurator();
      const order = chooseRtOrder(readRtOrders());
      if (!order) return;
      const field = rtCommentField();
      const generated = order.details.comment;
      if (!generated || !field || field.disabled || field.readOnly) {
        window.alert('Откройте выбранный тариф и проверьте, что поле «Дополнительная информация» доступно.');
        return;
      }
      let existing = field.value.trimEnd();
      if (lastGeneratedRtComment && existing.includes(lastGeneratedRtComment)) {
        existing = existing.replace(lastGeneratedRtComment, generated);
      } else if (/(?:^|\n)ООО Онлайн Сервисы\r?\nНазвание тарифа:/u.test(existing)) {
        if (!window.confirm('Заменить ранее собранный комментарий о тарифе?')) return;
        existing = existing.replace(/(^|\n)ООО Онлайн Сервисы\r?\nНазвание тарифа:[\s\S]*$/u, (_, prefix) => prefix + generated);
      } else {
        existing = [existing, generated].filter(Boolean).join('\n');
      }
      if (field.maxLength > 0 && existing.length > field.maxLength) {
        window.alert('Комментарий превышает допустимую длину. Сократите текст в поле «Дополнительная информация».');
        return;
      }
      selectedRtTariff = order.tariff;
      lastGeneratedRtComment = generated;
      if (field.maxLength > 0) editor.maxLength = field.maxLength;
      editor.value = existing;
      editor.hidden = false;
      editor.dispatchEvent(new Event('input'));
    });
    copy.addEventListener('click', async () => {
      await expandRtConfigurator();
      const order = chooseRtOrder(rtOrdersWithComment());
      if (!order) return;
      if (!order.tariff) {
        window.alert('Выберите тариф в веб-компоненте РТ, чтобы скопировать заявку без номера.');
        return;
      }
      GM_setClipboard(JSON.stringify({ source: 'rt-advisor', number: '', ...order }), 'text', () => {
        copy.textContent = 'Скопировано без номера';
      });
    });
    const actions = save.closest('.btn-bar') ?? save.parentElement;
    save.after(button);
    button.after(copy);
    actions.after(editor);
  }

  function mountOrderCopy() {
    if (document.getElementById('adviser-rt-copy-order')) return;
    const confirmation = /Заявка\s*№\s*(\d+)\s+успешно сохранена/iu;
    const message = [...document.querySelectorAll('div, p, span')].find(element =>
      visible(element) && confirmation.test(element.textContent) &&
      ![...element.children].some(child => confirmation.test(child.textContent)));
    if (!message) return;
    const button = document.createElement('button');
    button.id = 'adviser-rt-copy-order';
    button.type = 'button';
    button.className = 'btn-type-1';
    button.textContent = 'Скопировать в Advisor';
    button.addEventListener('click', () => {
      const number = message.textContent.match(confirmation)?.[1];
      const order = number && chooseRtOrder(savedRtOrders ?? readRtOrders());
      if (!order) return;
      GM_setClipboard(JSON.stringify({ source: 'rt-advisor', number, ...order }), 'text', () => {
        button.textContent = 'Заявка скопирована';
      });
    });
    message.after(button);
  }

  function mountRostelecom() {
    captureRtCalendar();
    mount();
    mountRtComment();
    mountOrderCopy();
  }

  document.addEventListener('click', event => {
    if (event.target.closest?.('.setInstallDateTime')) rtCalendarDates = undefined;
    if (event.target.closest?.('.ts-modal-button-select, .ts-modal-button-close, #vueTimeTable #header input')) {
      captureRtCalendar();
    }
    if (event.target.closest?.('.saveOrderBtn')) {
      savedRtOrders = rtOrdersWithComment();
    }
  }, true);
  mountRostelecom();
  new MutationObserver(mountRostelecom).observe(document.body, { childList: true, subtree: true });
    });
  }
})();
