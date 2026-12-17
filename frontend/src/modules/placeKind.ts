/**
 * What a geocoder row is, in a word the list can show next to its address ("Estación", "Templo o santuario").
 * Production measurement, Dec 17 2026 (docs/design/ux-ronda-4/tareas-nucleo.md): "Fushimi Inari" answered only its
 * station and "Tōfuku-ji" answered two rows with no way to tell the temple from the station, so a person added the
 * wrong one. The geocoder passes OSM's main tag (category = key, type = value); this maps the common ones to a few
 * kinds and leaves the rest unnamed, because a wrong word is worse than none.
 */
export type PlaceKind =
  | 'station' | 'worship' | 'museum' | 'park' | 'castle' | 'attraction' | 'viewpoint'
  | 'market' | 'shop' | 'lodging' | 'food' | 'cafe' | 'town' | 'area';

const STATION_TYPES = new Set(['station', 'halt', 'stop', 'subway_entrance', 'tram_stop', 'stop_position', 'platform']);
const LODGING_TYPES = new Set(['hotel', 'hostel', 'guest_house', 'motel', 'apartment', 'chalet', 'alpine_hut']);
const FOOD_TYPES = new Set(['restaurant', 'fast_food', 'food_court', 'bar', 'pub', 'izakaya']);
const TOWN_TYPES = new Set(['city', 'town', 'village', 'hamlet', 'municipality']);
const AREA_TYPES = new Set(['suburb', 'neighbourhood', 'quarter', 'borough', 'city_block', 'district']);
const WORSHIP_TYPES = new Set(['place_of_worship', 'temple', 'shrine', 'church', 'cathedral', 'chapel', 'mosque', 'synagogue', 'monastery']);

export function placeKind(category: string | undefined, type: string | undefined): PlaceKind | null {
  if (!category || !type) return null;
  if ((category === 'railway' || category === 'public_transport') && STATION_TYPES.has(type)) return 'station';
  if (WORSHIP_TYPES.has(type) && (category === 'amenity' || category === 'building' || category === 'historic')) return 'worship';
  if (category === 'tourism') {
    if (type === 'museum' || type === 'gallery') return 'museum';
    if (type === 'viewpoint') return 'viewpoint';
    if (LODGING_TYPES.has(type)) return 'lodging';
    if (type === 'attraction' || type === 'theme_park' || type === 'zoo' || type === 'aquarium') return 'attraction';
    return null;
  }
  if (category === 'historic') return type === 'castle' ? 'castle' : 'attraction';
  if (category === 'leisure' && (type === 'park' || type === 'garden' || type === 'nature_reserve')) return 'park';
  if (category === 'amenity') {
    if (type === 'marketplace') return 'market';
    if (type === 'cafe') return 'cafe';
    if (FOOD_TYPES.has(type)) return 'food';
    return null;
  }
  if (category === 'shop') return type === 'mall' || type === 'department_store' ? 'market' : 'shop';
  if (category === 'place' || category === 'boundary') {
    if (TOWN_TYPES.has(type)) return 'town';
    if (AREA_TYPES.has(type) || category === 'boundary') return 'area';
  }
  return null;
}
