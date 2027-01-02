// The pieces on the hotel's paper Laundry List (photo from the user, 2027-01-01) and the services offered for each:
// L laundry, D dry cleaning, P pressing. A letter left out is "N/A" on the paper. Prices and the written rules on the paper
// are left out on the user's instruction.
export const LIST_SERVICES = { laundry: 'Laundry', dry_clean: 'Dry cleaning', pressing: 'Pressing' };
const LETTERS = { laundry: 'L', dry_clean: 'D', pressing: 'P' };
const PAPER = {
  Ladies: [
    ['Blouse', 'LDP'], ['Brassiere', 'LP'], ['Dress', 'LDP'], ['Evening dress', 'DP'], ['Handkerchief', 'LP'], ['Jacket', 'DP'],
    ['Jogging suit', 'LP'], ['Nightgown', 'LDP'], ['Panties', 'LP'], ['Pyjamas', 'LDP'], ['Shirt', 'LDP'], ['Silk shirt', 'DP'],
    ['Shorts', 'LP'], ['Skirt', 'LDP'], ['Pleated or long skirt', 'LDP'], ['Socks', 'LP'], ['Suit', 'DP'], ['Sweater', 'LP'],
    ['T-shirt', 'LP'], ['Trousers', 'LDP']
  ],
  Gentlemen: [
    ['Handkerchief', 'LP'], ['Jacket', 'DP'], ['Jogging suit', 'LP'], ['Pyjamas', 'LDP'], ['Shirt', 'LDP'], ['Silk shirt', 'DP'],
    ['Shorts', 'LP'], ['Socks', 'LP'], ['Suit', 'DP'], ['Sweater', 'LP'], ['Tie', 'DP'], ['T-shirt', 'LP'],
    ['Trousers', 'LDP'], ['Undershirt', 'LP'], ['Undershorts', 'LP']
  ],
  Children: [
    ['Blouse', 'LDP'], ['Dress', 'LDP'], ['Jacket', 'DP'], ['Jogging suit', 'LP'], ['Panties', 'LP'], ['Pyjamas', 'LP'],
    ['Shirt', 'LDP'], ['Shorts', 'LP'], ['Skirt', 'LDP'], ['Socks', 'LP'], ['Suit', 'DP'], ['Sweater', 'LP'],
    ['T-shirt', 'LP'], ['Trousers', 'LDP'], ['Undershirt', 'LP']
  ],
  // Not on the paper: a piece that fits nowhere else can still be counted.
  Other: [['Swimwear', 'LDP'], ['Other item', 'LDP']]
};

// A piece is stored under a readable name, like "Jogging suit (Ladies, laundry)", so lists, alerts and Excel show it as it is.
const keyOf = (name, section, service) => `${name} (${section === 'Other' ? '' : `${section}, `}${LIST_SERVICES[service].toLowerCase()})`;
export const LAUNDRY_LIST = Object.entries(PAPER).map(([section, rows]) => ({
  section,
  items: rows.map(([name, offered]) => ({ name, options: Object.fromEntries(Object.keys(LIST_SERVICES).filter((service) => offered.includes(LETTERS[service])).map((service) => [service, keyOf(name, section, service)])) }))
}));
// The stored name of a piece → its service.
export const LIST_ITEMS = new Map(LAUNDRY_LIST.flatMap(({ items }) => items.flatMap(({ options }) => Object.entries(options).map(([service, key]) => [key, service]))));
