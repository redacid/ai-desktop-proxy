// Reuse the MkDocs index and search modal. Match word fragments across Ukrainian inflections.
document.addEventListener('DOMContentLoaded', async () => {
  const input = document.getElementById('mkdocs-search-query')
  const results = document.getElementById('mkdocs-search-results')
  input.value = new URLSearchParams(location.search).get('q') || ''
  let sections
  try {
    const response = await fetch(`${base_url}/search/search_index.json`)
    const index = await response.json()
    sections = index.docs.filter(doc => doc.location.startsWith('uk/') && doc.location.includes('#'))
  } catch {
    results.textContent = 'Не вдалося завантажити пошуковий індекс.'
    return
  }

  function search() {
    const query = input.value.trim().toLowerCase()
    results.replaceChildren()
    if (!query) return
    const terms = query.split(/\s+/)
    for (const section of sections) {
      const text = (section.title + ' ' + section.text).toLowerCase()
      if (!terms.every(term => text.includes(term))) continue
      const link = document.createElement('a')
      link.href = `${base_url}/${section.location}`
      link.textContent = section.title
      const heading = document.createElement('h3')
      heading.append(link)
      const summary = document.createElement('p')
      summary.textContent = section.text.slice(0, 180)
      results.append(heading, summary)
    }
    if (!results.childElementCount) results.textContent = results.dataset.noResultsText
  }
  input.addEventListener('input', search)
  search()
})
