import type { CatalogItemDto } from '../../../../src/contracts/api';
import { AppIcon } from '../components';

// What the app is: icon, description, the project's pages and the screenshots (gallery = the enlarged one, if any).
export function AppIntro({ item, gallery, setGallery }: { item: CatalogItemDto; gallery: number | null; setGallery: (index: number | null) => void }) {
  return (
    <>
      <div className="app-head">
        <AppIcon packageId={item.id} icon={item.presentation.icon} name={item.name} size={56} />
        <div className="stack app-head-text">
          <p className="lead">{item.description}</p>
          {/* decision 164: the project's own pages, from the manifest; the source code (GitHub) first */}
          {(item.presentation.source || item.presentation.website) && (
            <p className="row wrap app-links small">
              {item.presentation.source && (
                <a href={item.presentation.source} target="_blank" rel="noopener noreferrer">
                  {/^https:\/\/github\.com\//.test(item.presentation.source) ? 'Source code on GitHub' : 'Source code'} ↗
                </a>
              )}
              {item.presentation.website && item.presentation.website !== item.presentation.source && (
                <a href={item.presentation.website} target="_blank" rel="noopener noreferrer">
                  {!item.presentation.source && /^https:\/\/github\.com\//.test(item.presentation.website) ? 'Project on GitHub' : 'Website'} ↗
                </a>
              )}
              {item.presentation.developer && <span className="muted">by {item.presentation.developer}</span>}
            </p>
          )}
        </div>
      </div>
      {item.presentation.gallery.length > 0 && (
        <div className="gallery">
          {gallery !== null ? (
            <figure className="gallery-big">
              <img src={`/v1/catalog/${item.id}/asset/${item.presentation.gallery[gallery]}`} alt={`${item.name} screenshot ${gallery + 1}`} />
              <div className="row between">
                <span className="row">
                  <button className="btn ghost small" disabled={gallery === 0} onClick={() => setGallery(gallery - 1)} aria-label="Previous screenshot">
                    ‹
                  </button>
                  <span className="muted small">
                    {gallery + 1} / {item.presentation.gallery.length}
                  </span>
                  <button className="btn ghost small" disabled={gallery === item.presentation.gallery.length - 1} onClick={() => setGallery(gallery + 1)} aria-label="Next screenshot">
                    ›
                  </button>
                </span>
                <button className="btn ghost small" onClick={() => setGallery(null)}>
                  Close
                </button>
              </div>
            </figure>
          ) : (
            <ul className="plain gallery-strip" aria-label={`${item.name} screenshots`}>
              {item.presentation.gallery.map((g, i) => (
                <li key={g}>
                  <button className="gallery-thumb" onClick={() => setGallery(i)} aria-label={`Enlarge screenshot ${i + 1}`}>
                    <img src={`/v1/catalog/${item.id}/asset/${g}`} alt={`${item.name} screenshot ${i + 1}`} loading="lazy" />
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </>
  );
}
